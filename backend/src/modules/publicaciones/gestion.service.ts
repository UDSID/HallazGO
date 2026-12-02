import { HttpStatus, Injectable } from '@nestjs/common';
import type { UsuarioSesion } from '../../comun/autorizacion/roles.js';
import { ErrorApp } from '../../comun/errores/error-app.js';
import { AuditoriaService } from '../../lib/auditoria/auditoria.service.js';
import { CoincidenciasService } from '../coincidencias/coincidencias.service.js';
import { esEditable } from './estados.js';
import { ajustarFechaSuceso } from './fecha-suceso.js';
import type { DatosCrear, DatosEditar } from './gestion.schemas.js';
import { GestionRepository } from './gestion.repository.js';
import { PublicacionesService } from './publicaciones.service.js';
import { PublicacionesRepository, type Tx } from './publicaciones.repository.js';

export interface Contexto {
  usuario: UsuarioSesion;
  ip: string | null;
}

// Error 400 con el campo marcado, igual que los de ValidacionZod: el formulario
// lo muestra junto al campo, aunque la regla se haya revisado aquí y no en Zod.
const campoInvalido = (campo: string, mensaje: string) =>
  new ErrorApp(HttpStatus.BAD_REQUEST, 'SOLICITUD_INVALIDA', 'Revisa los datos enviados.', [
    { campo, mensaje },
  ]);

const noEncontrada = () =>
  new ErrorApp(HttpStatus.NOT_FOUND, 'PUBLICACION_NO_ENCONTRADA', 'La publicación no existe.');

@Injectable()
export class GestionService {
  constructor(
    private readonly repo: GestionRepository,
    // Un solo lugar escribe historial_estado: el repositorio del módulo de publicaciones.
    private readonly repoPublicaciones: PublicacionesRepository,
    private readonly publicaciones: PublicacionesService,
    private readonly auditoria: AuditoriaService,
    private readonly coincidencias: CoincidenciasService,
  ) {}

  // RF-06 / RF-07: crear un ENCONTRADO o un PERDIDO.
  async crear(datos: DatosCrear, ctx: Contexto) {
    const ahora = new Date();
    // Reloj del celular unos minutos adelantado → se toma como "ahora" (fecha-suceso.ts).
    const fecha_suceso = ajustarFechaSuceso(datos.fecha_suceso, ahora);
    if (!fecha_suceso) {
      throw campoInvalido('fecha_suceso', 'La fecha no puede estar en el futuro');
    }

    const creada = await this.repo.enTransaccion(async (tx) => {
      const idLugar = await this.lugarDe(tx, datos);
      const sensible = await this.revisarCatalogos(tx, datos.id_categoria, idLugar);
      const { id } = await this.repo.crear(tx, {
        id_usuario: ctx.usuario.id,
        id_categoria: datos.id_categoria,
        id_lugar: idLugar,
        ...(datos.ubicacion !== undefined && { ubicacion: datos.ubicacion }),
        ...(datos.tipo === 'ENCONTRADO' && datos.pista !== undefined && { pista: datos.pista }),
        tipo: datos.tipo,
        titulo: datos.titulo,
        descripcion: datos.descripcion,
        fecha_suceso,
        ahora,
      });
      if (datos.tipo === 'ENCONTRADO') {
        await this.repo.guardarDetalle(tx, id, datos.detalle_reservado);
      }
      await this.repoPublicaciones.agregarHistorial(tx, {
        id_publicacion: id,
        estado_anterior: null, // el CHECK permite NULL solo en el primer registro
        estado_nuevo: 'ACTIVA',
        id_usuario: ctx.usuario.id,
        motivo: 'Publicación creada',
      });
      await this.auditoria.registrar(
        {
          accion: 'PUBLICACION_CREADA',
          entidad: 'publicacion',
          id_entidad: id,
          id_usuario: ctx.usuario.id,
          detalle: { tipo: datos.tipo }, // nunca el texto del detalle reservado
          ip: ctx.ip,
        },
        tx,
      );
      const publicacion = await this.repo.resumen(tx, id);
      // Regla 6.6: si la categoría es sensible, el frontend muestra el aviso de tapar datos.
      return { ...publicacion, aviso_sensible: sensible };
    });

    // RF-24: avisar a los autores de PERDIDOS compatibles. DESPUÉS de la transacción
    // (no se avisa de algo que al final no se guardó) y sin poder romper la creación.
    if (datos.tipo === 'ENCONTRADO') {
      await this.coincidencias.alPublicarEncontrado(creada.id);
    }
    return creada;
  }

  // RF-10: el autor edita mientras la publicación no esté en un estado final.
  async editar(id: number, datos: DatosEditar, ctx: Contexto) {
    const ahora = new Date();
    return this.repo.enTransaccion(async (tx) => {
      const actual = await this.repo.paraEditar(tx, id);
      if (!actual) throw noEncontrada();
      if (actual.id_usuario !== ctx.usuario.id) {
        throw new ErrorApp(
          HttpStatus.FORBIDDEN,
          'PROHIBIDO',
          'Solo el autor puede editar esta publicación.',
        );
      }
      if (!esEditable(actual.estado)) {
        throw new ErrorApp(
          HttpStatus.CONFLICT,
          'PUBLICACION_NO_EDITABLE',
          `Una publicación ${actual.estado} ya no se puede editar.`,
        );
      }

      const { detalle_reservado, id_sede, ...cambios } = datos;
      // Cambiar de sede = pasar al lugar "General" de la nueva sede (ver crear).
      if (id_sede !== undefined) cambios.id_lugar = await this.lugarDe(tx, { id_sede });
      if (cambios.pista && actual.tipo === 'PERDIDO') {
        throw campoInvalido('pista', 'Un objeto perdido no lleva pista (solo los encontrados)');
      }
      if (detalle_reservado !== undefined) {
        if (actual.tipo === 'PERDIDO') {
          throw campoInvalido(
            'detalle_reservado',
            'Un objeto perdido no lleva detalle reservado (solo los encontrados)',
          );
        }
        // Si ya alguien reclamó, cambiar el detalle permitiría "ajustarlo" a la
        // respuesta de un reclamante (para aceptarla o para rechazarla).
        if (actual.reclamaciones > 0) {
          throw new ErrorApp(
            HttpStatus.CONFLICT,
            'DETALLE_BLOQUEADO',
            'El detalle reservado no se puede cambiar porque ya hay reclamaciones.',
          );
        }
      }
      // La pista no puede revelar el detalle reservado. El esquema Zod solo lo revisa si
      // los dos llegan juntos; aquí se compara lo que cambia con lo que ya está guardado.
      if (cambios.pista || detalle_reservado !== undefined) {
        const guardado = await this.repo.pistaYDetalle(tx, id);
        const pista = cambios.pista !== undefined ? cambios.pista : guardado.pista;
        const detalle = detalle_reservado ?? guardado.detalle;
        if (pista && detalle && pista.toLowerCase().includes(detalle.toLowerCase())) {
          throw campoInvalido(
            cambios.pista ? 'pista' : 'detalle_reservado',
            cambios.pista
              ? 'La pista no puede incluir el detalle reservado'
              : 'El detalle reservado no puede estar escrito en la pista',
          );
        }
      }
      // CHECK de la BD: fecha_suceso <= fecha_creacion (la de la publicación, no "ahora").
      if (
        cambios.fecha_suceso &&
        cambios.fecha_suceso.getTime() > actual.fecha_creacion.getTime()
      ) {
        throw campoInvalido(
          'fecha_suceso',
          'La fecha no puede ser posterior al momento en que publicaste',
        );
      }
      if (cambios.id_categoria !== undefined || cambios.id_lugar !== undefined) {
        await this.revisarCatalogos(tx, cambios.id_categoria, cambios.id_lugar);
      }

      await this.repo.actualizar(tx, id, cambios, ahora);
      if (detalle_reservado !== undefined) {
        await this.repo.guardarDetalle(tx, id, detalle_reservado);
      }
      await this.auditoria.registrar(
        {
          accion: 'PUBLICACION_EDITADA',
          entidad: 'publicacion',
          id_entidad: id,
          id_usuario: ctx.usuario.id,
          // Solo QUÉ campos cambiaron, no sus valores (el detalle reservado nunca se guarda aquí).
          detalle: {
            campos: Object.keys(datos).filter((k) => datos[k as keyof DatosEditar] !== undefined),
          },
          ip: ctx.ip,
        },
        tx,
      );
      return this.repo.resumen(tx, id);
    });
  }

  // DELETE: retirar (cambia el estado; la fila NO se borra). Autor, moderador o admin.
  async retirar(id: number, ctx: Contexto) {
    const autor = await this.repo.autorDe(id);
    if (autor === null) throw noEncontrada();
    const esAutor = autor === ctx.usuario.id;
    const esModeracion = ctx.usuario.rol === 'MODERADOR' || ctx.usuario.rol === 'ADMIN';
    if (!esAutor && !esModeracion) {
      throw new ErrorApp(
        HttpStatus.FORBIDDEN,
        'PROHIBIDO',
        'Solo el autor o un moderador pueden retirar esta publicación.',
      );
    }
    // La máquina de estados (del módulo de publicaciones) decide si se puede: por
    // ejemplo, una ENTREGADA no se retira (409 TRANSICION_INVALIDA).
    const cambio = await this.publicaciones.cambiarEstado(id, 'RETIRADA', {
      id_usuario: ctx.usuario.id,
      ip: ctx.ip,
      motivo: esAutor ? 'Retirada por el autor' : 'Retirada por moderación',
    });
    return { id, estado: cambio.hacia };
  }

  // El lugar llega como id_lugar (un edificio del catálogo) o como id_sede: en ese caso
  // la publicación queda en el lugar "General" de la sede y el detalle va en `ubicacion`.
  // Así el motor de coincidencias, las estadísticas y los filtros siguen usando id_lugar.
  private async lugarDe(tx: Tx, d: { id_lugar?: number; id_sede?: number }): Promise<number> {
    if (d.id_lugar !== undefined) return d.id_lugar;
    const id = d.id_sede === undefined ? null : await this.repo.lugarGeneral(tx, d.id_sede);
    if (id === null) throw campoInvalido('id_sede', 'Elige una sede válida');
    return id;
  }

  // Devuelve si la categoría es sensible. Lanza 400 con el campo marcado si algo no sirve.
  private async revisarCatalogos(tx: Tx, idCategoria?: number, idLugar?: number) {
    let sensible = false;
    if (idCategoria !== undefined) {
      const cat = await this.repo.categoria(tx, idCategoria);
      if (!cat || !cat.activa) throw campoInvalido('id_categoria', 'Elige una categoría válida');
      sensible = cat.sensible;
    }
    if (idLugar !== undefined && !(await this.repo.lugarExiste(tx, idLugar))) {
      throw campoInvalido('id_lugar', 'Elige un lugar válido');
    }
    return sensible;
  }
}
