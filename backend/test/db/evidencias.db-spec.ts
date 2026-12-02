// Foto de evidencia de una reclamación: se sube con la reclamación (multipart) y
// solo la ven las dos partes. HTTP real (Supertest) contra PostgreSQL real.
import { JwtService } from '@nestjs/jwt';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import sharp from 'sharp';
import request from 'supertest';
import { AppModule } from '../../src/app.module.js';
import { configurarApp } from '../../src/configurar-app.js';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { AlmacenamientoService } from '../../src/lib/almacenamiento/almacenamiento.service.js';
import { clienteTest, crearUsuario, unico } from './ayudas.js';

let prisma: PrismaClient;
let app: NestExpressApplication;
let http: ReturnType<typeof request>;
let almacenamiento: AlmacenamientoService;
const token: Record<string, string> = {};
let idPub: number;
let jpeg: Buffer;

const conSesion = (r: request.Test, quien: string) =>
  r.set('Authorization', `Bearer ${token[quien]}`);
const evidenciasGuardadas = () =>
  [...almacenamiento.enMemoria.keys()].filter((k) => k.startsWith('reclamaciones/'));

beforeAll(async () => {
  prisma = clienteTest();
  const modulo = await Test.createTestingModule({ imports: [AppModule] }).compile();
  app = modulo.createNestApplication<NestExpressApplication>({ logger: false });
  configurarApp(app);
  await app.init();
  http = request(app.getHttpServer());
  almacenamiento = app.get(AlmacenamientoService);

  const jwt = app.get(JwtService);
  const ids: Record<string, number> = {};
  for (const nombre of ['autora', 'reclamante', 'otro', 'curioso']) {
    const u = await crearUsuario(prisma);
    ids[nombre] = u.id;
    token[nombre] = await jwt.signAsync({ sub: u.id, rol: 'USUARIO' });
  }
  const sede = await prisma.sede.create({ data: { nombre: unico('Sede Ev ') } });
  const lugar = await prisma.lugar.create({ data: { id_sede: sede.id, edificio: 'Aulas' } });
  const cat = await prisma.categoria.create({ data: { nombre: unico('Cat Ev ') } });
  const ahora = Date.now();
  idPub = (
    await prisma.publicacion.create({
      data: {
        id_usuario: ids.autora!,
        id_categoria: cat.id,
        id_lugar: lugar.id,
        tipo: 'ENCONTRADO',
        titulo: 'Morral azul encontrado',
        descripcion: 'Morral azul con llavero',
        fecha_creacion: new Date(ahora),
        fecha_suceso: new Date(ahora - 3_600_000),
      },
    })
  ).id;
  await prisma.detalle_reservado.create({
    data: { id_publicacion: idPub, texto: 'llavero de oso' },
  });

  // JPEG con EXIF (incluye datos de la cámara) para comprobar que se pierden.
  jpeg = await sharp({
    create: { width: 300, height: 200, channels: 3, background: '#3366aa' },
  })
    .jpeg()
    .withExif({ IFD0: { Make: 'CamaraDePrueba' } })
    .toBuffer();
});

afterAll(async () => {
  await app.close();
  await prisma.$disconnect();
});

describe('foto de evidencia', () => {
  let url: string;

  it('reclamar con foto la guarda como WEBP sin EXIF', async () => {
    const res = await conSesion(
      http.post(`/api/publicaciones/${idPub}/reclamaciones`),
      'reclamante',
    )
      .field('respuesta_detalle', 'tiene un llavero de oso')
      .attach('foto', jpeg, 'yo-con-el-morral.jpg')
      .expect(201);
    const r = await prisma.reclamacion.findUniqueOrThrow({ where: { id: res.body.id } });
    expect(r.evidencia_url).toMatch(/^\/api\/reclamaciones\/evidencias\/[0-9a-f-]{36}\.webp$/);
    url = r.evidencia_url!;

    const guardada = almacenamiento.enMemoria.get(`reclamaciones/${url.split('/').pop()}`)!;
    const meta = await sharp(guardada.contenido).metadata();
    expect(meta.format).toBe('webp');
    expect(meta.exif).toBeUndefined();
  });

  it('la ven la autora y el reclamante; otro usuario recibe 404 y un visitante 401', async () => {
    for (const quien of ['autora', 'reclamante']) {
      const res = await conSesion(http.get(url), quien).expect(200);
      expect(res.headers['content-type']).toBe('image/webp');
      expect(res.headers['cache-control']).toContain('private');
    }
    await conSesion(http.get(url), 'curioso').expect(404);
    await http.get(url).expect(401);
    // Un nombre con otra forma ni siquiera se busca.
    await conSesion(http.get('/api/reclamaciones/evidencias/..%2F..%2Fsecreto'), 'autora').expect(
      404,
    );
  });

  it('la autora ve la URL de la foto en el panel de reclamaciones', async () => {
    const res = await conSesion(
      http.get(`/api/publicaciones/${idPub}/reclamaciones`),
      'autora',
    ).expect(200);
    expect(res.body.reclamaciones[0].evidencia_url).toBe(url);
  });

  it('un archivo que no es imagen → 400 y no se guarda nada', async () => {
    const antes = evidenciasGuardadas().length;
    const res = await conSesion(http.post(`/api/publicaciones/${idPub}/reclamaciones`), 'otro')
      .field('respuesta_detalle', 'es mío')
      .attach('foto', Buffer.from('no soy una imagen'), 'falsa.jpg')
      .expect(400);
    expect(res.body.error.codigo).toBe('IMAGEN_INVALIDA');
    expect(evidenciasGuardadas().length).toBe(antes);
    expect(await prisma.reclamacion.count({ where: { id_publicacion: idPub } })).toBe(1);
  });

  it('si la reclamación falla (duplicada), la foto ya subida se borra', async () => {
    const antes = evidenciasGuardadas().length;
    const res = await conSesion(
      http.post(`/api/publicaciones/${idPub}/reclamaciones`),
      'reclamante',
    )
      .field('respuesta_detalle', 'otra vez')
      .attach('foto', jpeg, 'otra.jpg')
      .expect(409);
    expect(res.body.error.codigo).toBe('RECLAMACION_DUPLICADA');
    expect(evidenciasGuardadas().length).toBe(antes);
  });

  it('sin foto sigue funcionando con JSON, y un enlace externo ya no se acepta', async () => {
    const res = await conSesion(http.post(`/api/publicaciones/${idPub}/reclamaciones`), 'otro')
      .send({ respuesta_detalle: 'es mío', evidencia_url: 'https://sitio-raro.example/x' })
      .expect(201);
    const r = await prisma.reclamacion.findUniqueOrThrow({ where: { id: res.body.id } });
    expect(r.evidencia_url).toBeNull();
  });
});
