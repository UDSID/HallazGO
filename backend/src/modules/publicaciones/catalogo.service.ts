import { HttpStatus, Injectable } from '@nestjs/common';
import type { UsuarioSesion } from '../../comun/autorizacion/roles.js';
import { ErrorApp } from '../../comun/errores/error-app.js';
import {
  CatalogoRepository,
  type DetallePublicacion,
  type FiltrosCatalogo,
  type ItemCatalogo,
} from './catalogo.repository.js';
import { esModeracion } from './visibilidad.js';

export const LIMITE_POR_DEFECTO = 20;
export const LIMITE_MAXIMO = 50; // §8: ?limite=… nunca más de 50

export type ParametrosCatalogo = Omit<FiltrosCatalogo, 'limite' | 'desplazamiento' | 'orden'> & {
  orden?: FiltrosCatalogo['orden'];
  pagina?: number;
  limite?: number;
};

export interface PaginaCatalogo {
  datos: ItemCatalogo[];
  total: number;
  pagina: number;
  limite: number;
}

@Injectable()
export class CatalogoService {
  constructor(private readonly repo: CatalogoRepository) {}

  // GET /publicaciones (§8). El controlador validará los parámetros con Zod;
  // aquí igual se acotan, por si otro módulo llama al servicio con valores raros.
  async listar(p: ParametrosCatalogo): Promise<PaginaCatalogo> {
    const limite = Math.min(Math.max(Math.trunc(p.limite ?? LIMITE_POR_DEFECTO), 1), LIMITE_MAXIMO);
    const pagina = Math.max(Math.trunc(p.pagina ?? 1), 1);
    const q = p.q?.trim() || undefined; // "   " no es una búsqueda

    const { items, total } = await this.repo.buscar({
      ...p,
      q,
      orden: p.orden ?? (q ? 'relevancia' : 'recientes'),
      limite,
      desplazamiento: (pagina - 1) * limite,
    });
    return { datos: items, total, pagina, limite };
  }

  // GET /publicaciones/:id (§8): sin detalle reservado ni datos de contacto.
  // `oculta: true` solo le llega a moderación: al autor no se le revela.
  async detalle(
    id: number,
    usuario?: UsuarioSesion,
  ): Promise<DetallePublicacion & { oculta?: true }> {
    const publicacion = await this.repo.detalle(id, usuario);
    if (!publicacion) {
      throw new ErrorApp(
        HttpStatus.NOT_FOUND,
        'PUBLICACION_NO_ENCONTRADA',
        'La publicación no existe.',
      );
    }
    const { oculta, ...publica } = publicacion;
    return oculta && esModeracion(usuario) ? { ...publica, oculta: true } : publica;
  }
}
