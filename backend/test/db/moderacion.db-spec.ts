// Reportes y moderación (RF-26, RF-27) por HTTP real contra PostgreSQL real.
import { JwtService } from '@nestjs/jwt';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../../src/app.module.js';
import { configurarApp } from '../../src/configurar-app.js';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { clienteTest, crearPublicacion, crearUsuario } from './ayudas.js';

let prisma: PrismaClient;
let app: NestExpressApplication;
let http: ReturnType<typeof request>;
const tokens: Record<string, string> = {};
const ids: Record<string, number> = {};
const textos: string[] = []; // todas las respuestas, para la revisión anti-fuga

const como = (quien: string | null) => {
  const r = (t: request.Test) => {
    const conSesion = quien ? t.set('Authorization', `Bearer ${tokens[quien]}`) : t;
    return conSesion.expect((res) => {
      textos.push(JSON.stringify(res.body));
    });
  };
  return {
    get: (ruta: string) => r(http.get(ruta)),
    post: (ruta: string, cuerpo: object) => r(http.post(ruta).send(cuerpo)),
    patch: (ruta: string, cuerpo: object) => r(http.patch(ruta).send(cuerpo)),
  };
};

beforeAll(async () => {
  prisma = clienteTest();
  const modulo = await Test.createTestingModule({ imports: [AppModule] }).compile();
  app = modulo.createNestApplication<NestExpressApplication>({ logger: false });
  configurarApp(app);
  await app.init();
  http = request(app.getHttpServer());

  const jwt = app.get(JwtService);
  for (const [nombre, rol] of [
    ['autora', 'USUARIO'],
    ['ana', 'USUARIO'],
    ['beto', 'USUARIO'],
    ['moderadora', 'MODERADOR'],
    ['moderador2', 'MODERADOR'],
  ] as const) {
    const u = await crearUsuario(prisma);
    if (rol !== 'USUARIO') await prisma.usuario.update({ where: { id: u.id }, data: { rol } });
    ids[nombre] = u.id;
    tokens[nombre] = await jwt.signAsync({ sub: u.id, rol });
  }
  ids.pub = (await crearPublicacion(prisma, { tipo: 'ENCONTRADO', id_usuario: ids.autora })).id;
  ids.otra = (await crearPublicacion(prisma, { tipo: 'PERDIDO', id_usuario: ids.autora })).id;
});

afterAll(async () => {
  await app.close();
  await prisma.$disconnect();
});

describe('reportar (RF-26)', () => {
  it('pide sesión, motivo válido, y no deja reportar lo propio', async () => {
    await como(null)
      .post('/api/reportes', { id_publicacion: ids.pub, motivo: 'foto con datos' })
      .expect(401);
    await como('ana').post('/api/reportes', { id_publicacion: ids.pub, motivo: 'no' }).expect(400);
    const propio = await como('autora')
      .post('/api/reportes', { id_publicacion: ids.pub, motivo: 'me equivoqué' })
      .expect(409);
    expect(propio.body.error.codigo).toBe('REPORTE_PROPIO');
  });

  it('dos personas reportan la misma; la misma persona no repite mientras siga pendiente', async () => {
    const cuerpo = { id_publicacion: ids.pub, motivo: 'La foto muestra el número del documento' };
    ids.reporteAna = (await como('ana').post('/api/reportes', cuerpo).expect(201)).body.id;
    await como('beto').post('/api/reportes', cuerpo).expect(201);
    const dup = await como('ana').post('/api/reportes', cuerpo).expect(409);
    expect(dup.body.error.codigo).toBe('REPORTE_DUPLICADO');
  });
});

describe('bandeja del moderador (RF-27)', () => {
  it('un usuario normal no entra; la moderadora ve los pendientes, el más viejo primero', async () => {
    await como('ana').get('/api/admin/reportes').expect(403);
    // Un reporte de hace 50 h: ya pasó el plazo de 48 h.
    await prisma.$executeRaw`UPDATE reporte SET fecha = now() - interval '50 hours' WHERE id = ${ids.reporteAna}`;
    const res = await como('moderadora').get('/api/admin/reportes').expect(200);
    const mios = res.body.filter(
      (r: { publicacion: { id: number } }) => r.publicacion.id === ids.pub,
    );
    expect(mios).toHaveLength(2);
    expect(mios[0]).toMatchObject({ id: ids.reporteAna, vencido: true });
    expect(mios[0].horas_pendiente).toBeGreaterThanOrEqual(50);
    expect(mios[1].vencido).toBe(false);
    expect(Object.keys(mios[0].reportante).sort()).toEqual(['id', 'nombre']);
  });
});

describe('resolver (RF-27)', () => {
  it('dos moderadores resuelven EL MISMO reporte a la vez → uno gana, el otro 409', async () => {
    const r = await prisma.reporte.create({
      data: { id_publicacion: ids.otra, id_reportante: ids.beto, motivo: 'contenido repetido' },
    });
    const [a, b] = await Promise.all([
      como('moderadora').patch(`/api/admin/reportes/${r.id}`, { decision: 'DESCARTAR' }),
      como('moderador2').patch(`/api/admin/reportes/${r.id}`, { decision: 'DESCARTAR' }),
    ]);
    expect([a.status, b.status].sort((x, y) => x - y)).toEqual([204, 409]);
    expect((await prisma.reporte.findUniqueOrThrow({ where: { id: r.id } })).estado).toBe(
      'DESCARTADO',
    );
    // Descartar no oculta nada.
    await como(null).get(`/api/publicaciones/${ids.otra}`).expect(200);
  });

  it('OCULTAR: la publicación desaparece, se cierran TODOS sus reportes y se avisa a la autora', async () => {
    await como('moderadora')
      .patch(`/api/admin/reportes/${ids.reporteAna}`, {
        decision: 'OCULTAR',
        motivo: 'la foto muestra datos personales',
      })
      .expect(204);

    await como(null).get(`/api/publicaciones/${ids.pub}`).expect(404);
    const reportes = await prisma.reporte.findMany({ where: { id_publicacion: ids.pub } });
    expect(reportes.map((r) => [r.estado, r.id_moderador])).toEqual([
      ['RESUELTO', ids.moderadora],
      ['RESUELTO', ids.moderadora],
    ]);
    expect(
      await prisma.auditoria.count({
        where: { accion: 'MODERACION_OCULTAR', id_entidad: ids.reporteAna },
      }),
    ).toBe(1);

    const avisos = await como('autora').get('/api/notificaciones').expect(200);
    const aviso = avisos.body.datos.find((n: { tipo: string }) => n.tipo === 'MODERACION');
    expect(aviso.mensaje).toContain('la foto muestra datos personales');

    // Ya resuelto: no se resuelve dos veces; y una oculta no se puede volver a reportar.
    await como('moderadora')
      .patch(`/api/admin/reportes/${ids.reporteAna}`, { decision: 'DESCARTAR' })
      .expect(409);
    await como('ana')
      .post('/api/reportes', { id_publicacion: ids.pub, motivo: 'sigue ahí' })
      .expect(404);
  });
});

describe('ocultar sola con 5 reportes (2026-12-10)', () => {
  const grupo = (n: number) => [1, 2, 3, 4, 5].map((i) => `g${n}p${i}`);
  const reportar = (quien: string) =>
    como(quien).post('/api/reportes', { id_publicacion: ids.sombra, motivo: 'contenido indebido' });
  const ver = async (quien: string | null) =>
    (await como(quien).get(`/api/publicaciones/${ids.sombra}`)).status;
  const ultimoReporte = async () =>
    (
      await prisma.reporte.findFirstOrThrow({
        where: { id_publicacion: ids.sombra, estado: 'PENDIENTE' },
      })
    ).id;

  beforeAll(async () => {
    const jwt = app.get(JwtService);
    for (const nombre of [...grupo(1), ...grupo(2)]) {
      const u = await crearUsuario(prisma);
      ids[nombre] = u.id;
      tokens[nombre] = await jwt.signAsync({ sub: u.id, rol: 'USUARIO' });
    }
    ids.sombra = (
      await crearPublicacion(prisma, { tipo: 'ENCONTRADO', id_usuario: ids.autora })
    ).id;
  });

  it('con 4 se ve; con la 5.ª desaparece, también si llegan a la vez', async () => {
    const g = grupo(1);
    for (const quien of g.slice(0, 3)) await reportar(quien).expect(201);
    expect(await ver(null)).toBe(200);
    // La 4.ª y la 5.ª al mismo tiempo: sin el bloqueo, ninguna contaría 5.
    const [a, b] = await Promise.all([reportar(g[3]), reportar(g[4])]);
    expect([a.status, b.status]).toEqual([201, 201]);
    expect(await ver(null)).toBe(404);
    expect(await ver('ana')).toBe(404);
    const lista = await como(null).get('/api/publicaciones?limite=50').expect(200);
    expect(lista.body.datos.map((x: { id: number }) => x.id)).not.toContain(ids.sombra);
  });

  it('el autor no se entera: la ve igual, sin aviso y sin ninguna marca', async () => {
    const ficha = await como('autora').get(`/api/publicaciones/${ids.sombra}`).expect(200);
    expect(ficha.body).not.toHaveProperty('oculta');
    // Lo demás que pide su ficha también responde: un error aquí la delataría.
    await como('autora').get(`/api/publicaciones/${ids.sombra}/reclamaciones`).expect(200);
    await como('autora').get(`/api/publicaciones/${ids.sombra}/coincidencias`).expect(200);
    const mias = await como('autora').get('/api/usuarios/me/publicaciones').expect(200);
    expect(mias.body.find((x: { id: number }) => x.id === ids.sombra).oculta).toBe(false);
    expect((await reportar('autora').expect(409)).body.error.codigo).toBe('REPORTE_PROPIO');
    expect(
      await prisma.notificacion.count({
        where: { id_usuario: ids.autora, tipo: 'MODERACION', id_referencia: ids.sombra },
      }),
    ).toBe(0);
  });

  it('la moderadora sí la abre; al descartar vuelve a verse y se cierran los 5', async () => {
    const ficha = await como('moderadora').get(`/api/publicaciones/${ids.sombra}`).expect(200);
    expect(ficha.body.oculta).toBe(true);
    await como('moderadora')
      .patch(`/api/admin/reportes/${await ultimoReporte()}`, { decision: 'DESCARTAR' })
      .expect(204);
    expect(await ver(null)).toBe(200);
    expect(
      await prisma.reporte.count({ where: { id_publicacion: ids.sombra, estado: 'DESCARTADO' } }),
    ).toBe(5);
  });

  it('las mismas 5 no la vuelven a ocultar; hacen falta 5 nuevas', async () => {
    for (const quien of grupo(1)) await reportar(quien).expect(201);
    expect(await ver(null)).toBe(200);
    const g = grupo(2);
    for (const quien of g.slice(0, 4)) await reportar(quien).expect(201);
    expect(await ver(null)).toBe(200);
    await reportar(g[4]).expect(201);
    expect(await ver(null)).toBe(404);
  });

  it('si el moderador confirma, el autor deja de verla y recibe el aviso', async () => {
    await como('moderadora')
      .patch(`/api/admin/reportes/${await ultimoReporte()}`, { decision: 'OCULTAR' })
      .expect(204);
    expect(await ver('autora')).toBe(404);
    expect(await ver('moderadora')).toBe(200);
    expect(
      await prisma.notificacion.count({
        where: { id_usuario: ids.autora, tipo: 'MODERACION', id_referencia: ids.sombra },
      }),
    ).toBe(1);
  });
});

describe('seguridad', () => {
  it('ANTI-FUGA: ninguna respuesta trae correos ni hashes', () => {
    for (const t of textos) {
      expect(t).not.toContain('@udistrital.edu.co');
      expect(t).not.toContain('hash_contrasena');
    }
  });
});
