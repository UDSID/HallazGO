import type { UsuarioSesion } from '../../comun/autorizacion/roles.js';
import type { Prisma } from '../../generated/prisma/client.js';

export const esModeracion = (u?: UsuarioSesion) => u?.rol === 'MODERADOR' || u?.rol === 'ADMIN';

// ¿Quién puede abrir una publicación (ficha y fotos)?
//  - Cualquiera: las que no están ocultas.
//  - Moderador o admin: todas. Tienen que verla para decidir sobre sus reportes.
//  - El autor: también la suya EN REVISIÓN (oculta sola al juntar reportes), como si nada.
//    El ocultamiento es silencioso: un 404 en su propia publicación lo delataría.
//
// "En revisión" = oculta y con reportes PENDIENTES. Si la oculta un moderador, todos sus
// reportes quedan resueltos y el autor deja de verla (y recibe el aviso con el motivo).
export function visiblePara(usuario?: UsuarioSesion): Prisma.publicacionWhereInput {
  if (!usuario) return { oculta: false };
  if (esModeracion(usuario)) return {};
  return {
    OR: [
      { oculta: false },
      { id_usuario: usuario.id, reportes: { some: { estado: 'PENDIENTE' } } },
    ],
  };
}
