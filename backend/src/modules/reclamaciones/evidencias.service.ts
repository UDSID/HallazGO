import { randomUUID } from 'node:crypto';
import { HttpStatus, Injectable } from '@nestjs/common';
import { ErrorApp } from '../../comun/errores/error-app.js';
import { AlmacenamientoService } from '../../lib/almacenamiento/almacenamiento.service.js';
import { procesarImagen } from '../../lib/imagenes/procesar.js';
import { ReclamacionesRepository } from './reclamaciones.repository.js';
import { ReclamacionesService } from './reclamaciones.service.js';

export interface ArchivoEvidencia {
  buffer: Buffer;
  originalname: string;
}

// La URL guardada en reclamacion.evidencia_url apunta al backend, que revisa QUIÉN
// pide la foto antes de leerla del bucket privado.
export const PREFIJO_EVIDENCIA = '/api/reclamaciones/evidencias/';
// Solo nombres con la forma exacta que genera este servicio (UUID + .webp):
// así nadie puede pedir "../otra-cosa".
const ARCHIVO_VALIDO = /^[0-9a-f-]{36}\.webp$/;

// Foto de evidencia de una reclamación (RF-18). A diferencia de las fotos de las
// publicaciones, NO es pública: solo la ven quien reclama y la autora del hallazgo.
@Injectable()
export class EvidenciasService {
  constructor(
    private readonly reclamaciones: ReclamacionesService,
    private readonly repo: ReclamacionesRepository,
    private readonly almacenamiento: AlmacenamientoService,
  ) {}

  // Reclamar con foto opcional. La foto se procesa igual que las de las publicaciones
  // (bytes reales, WEBP, sin EXIF ni GPS) y se sube ANTES de crear la reclamación;
  // si la reclamación falla (duplicada, propia…), se borra de S3.
  async reclamar(datos: {
    id_publicacion: number;
    id_reclamante: number;
    respuesta_detalle: string;
    foto?: ArchivoEvidencia;
  }): Promise<{ id: number }> {
    const { foto, ...resto } = datos;
    if (!foto) return this.reclamaciones.crear(resto);

    const { grande } = await procesarImagen(foto.buffer, foto.originalname);
    const archivo = `${randomUUID()}.webp`;
    const clave = `reclamaciones/${archivo}`;
    await this.almacenamiento.subir(clave, grande, 'image/webp');
    try {
      return await this.reclamaciones.crear({
        ...resto,
        evidencia_url: `${PREFIJO_EVIDENCIA}${archivo}`,
      });
    } catch (e) {
      await this.almacenamiento.borrarSinRomper(clave);
      throw e;
    }
  }

  // GET /api/reclamaciones/evidencias/:archivo — solo las dos partes.
  // Mismo 404 si no existe o si no eres parte: no se revela qué evidencias hay.
  async leer(archivo: string, id_usuario: number) {
    const noExiste = () =>
      new ErrorApp(HttpStatus.NOT_FOUND, 'IMAGEN_NO_ENCONTRADA', 'La imagen no existe.');
    if (!ARCHIVO_VALIDO.test(archivo)) throw noExiste();
    const partes = await this.repo.partesDeEvidencia(`${PREFIJO_EVIDENCIA}${archivo}`);
    if (!partes || (id_usuario !== partes.id_autor && id_usuario !== partes.id_reclamante)) {
      throw noExiste();
    }
    const guardado = await this.almacenamiento.leer(`reclamaciones/${archivo}`);
    if (!guardado) throw noExiste();
    return guardado;
  }
}
