import { Injectable } from '@nestjs/common';
import type { estado_reporte } from '../../generated/prisma/client.js';
import { PrismaService } from '../../lib/prisma/prisma.service.js';
import type { Tx } from '../publicaciones/publicaciones.repository.js';

export type EstadoReporte = estado_reporte;

export interface ReporteBloqueado {
  id: number;
  estado: EstadoReporte;
  id_publicacion: number;
  id_autor: number;
  titulo: string;
  oculta: boolean;
}

@Injectable()
export class ModeracionRepository {
  constructor(private readonly prisma: PrismaService) {}

  enTransaccion<T>(trabajo: (tx: Tx) => Promise<T>): Promise<T> {
    return this.prisma.$transaction(trabajo);
  }

  // FOR UPDATE: los reportes y las decisiones sobre UNA publicación pasan de a uno. Así, dos
  // reportes a la vez no cuentan ambos 4 (y nadie la oculta).
  async bloquearPublicacion(tx: Tx, id: number) {
    const filas = await tx.$queryRaw<{ id_usuario: number; oculta: boolean }[]>`
      SELECT id_usuario, oculta FROM publicacion WHERE id = ${id} FOR UPDATE`;
    return filas[0] ?? null;
  }

  crearReporte(tx: Tx, datos: { id_publicacion: number; id_reportante: number; motivo: string }) {
    return tx.reporte.create({ data: datos, select: { id: true } });
  }

  // Cuántas personas cuentan para ocultarla: las que tienen un reporte PENDIENTE, menos
  // aquellas a quienes un moderador ya les descartó uno sobre esta misma publicación.
  // (Un reporte pendiente por persona: uq_reporte_pendiente_por_usuario.)
  async contarReportantes(tx: Tx, id_publicacion: number): Promise<number> {
    const filas = await tx.$queryRaw<{ total: number }[]>`
      SELECT count(*)::int AS total FROM reporte r
      WHERE r.id_publicacion = ${id_publicacion} AND r.estado = 'PENDIENTE'
        AND NOT EXISTS (
          SELECT 1 FROM reporte d
          WHERE d.id_publicacion = r.id_publicacion AND d.id_reportante = r.id_reportante
            AND d.estado = 'DESCARTADO')`;
    return filas[0].total;
  }

  // Bandeja del moderador: los más VIEJOS primero (el plazo es de 48 h).
  // Del reportante solo { id, nombre } (§6.3).
  listar(estado: EstadoReporte) {
    return this.prisma.reporte.findMany({
      where: { estado },
      select: {
        id: true,
        motivo: true,
        estado: true,
        fecha: true,
        fecha_resolucion: true,
        publicacion: { select: { id: true, titulo: true, estado: true, oculta: true } },
        reportante: { select: { id: true, nombre: true } },
      },
      orderBy: [{ fecha: 'asc' }, { id: 'asc' }],
      take: 100,
    });
  }

  // FOR UPDATE: dos moderadores resolviendo el mismo reporte a la vez no se pisan.
  // Primero la publicación y después el reporte: siempre en ese orden, para que dos
  // transacciones no se queden esperándose la una a la otra.
  async bloquear(tx: Tx, id: number): Promise<ReporteBloqueado | null> {
    await tx.$queryRaw`
      SELECT id FROM publicacion
      WHERE id = (SELECT id_publicacion FROM reporte WHERE id = ${id}) FOR UPDATE`;
    const filas = await tx.$queryRaw<ReporteBloqueado[]>`
      SELECT r.id, r.estado, r.id_publicacion, p.id_usuario AS id_autor, p.titulo, p.oculta
      FROM reporte r JOIN publicacion p ON p.id = r.id_publicacion
      WHERE r.id = ${id}
      FOR UPDATE OF r`;
    return filas[0] ?? null;
  }

  // fecha_resolucion = now() de la BD: se compara con `fecha` (también de la BD) en
  // chk_reporte_fechas (regla de fechas). Moderador y fecha van juntos: lo exige
  // chk_reporte_resolucion.
  async resolver(tx: Tx, id: number, estado: 'RESUELTO' | 'DESCARTADO', id_moderador: number) {
    await tx.$executeRaw`
      UPDATE reporte
      SET estado = ${estado}::estado_reporte, id_moderador = ${id_moderador}, fecha_resolucion = now()
      WHERE id = ${id}`;
  }

  // La decisión sobre una publicación oculta cierra TODOS sus reportes pendientes.
  async resolverPendientesDe(
    tx: Tx,
    id_publicacion: number,
    id_moderador: number,
    estado: 'RESUELTO' | 'DESCARTADO',
  ) {
    return tx.$executeRaw`
      UPDATE reporte
      SET estado = ${estado}::estado_reporte, id_moderador = ${id_moderador}, fecha_resolucion = now()
      WHERE id_publicacion = ${id_publicacion} AND estado = 'PENDIENTE'`;
  }

  async ocultar(tx: Tx, id_publicacion: number) {
    await tx.publicacion.update({ where: { id: id_publicacion }, data: { oculta: true } });
  }

  async mostrar(tx: Tx, id_publicacion: number) {
    await tx.publicacion.update({ where: { id: id_publicacion }, data: { oculta: false } });
  }
}
