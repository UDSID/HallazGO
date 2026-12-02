import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Ip,
  Param,
  Patch,
  Post,
  Res,
  StreamableFile,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Response } from 'express';
import { MAX_BYTES } from '../../lib/imagenes/procesar.js';
import type { UsuarioSesion } from '../../comun/autorizacion/roles.js';
import { Autenticado, UsuarioActual } from '../../comun/autorizacion/sesion.guard.js';
import { ValidacionZod } from '../../comun/validacion/validacion-zod.pipe.js';
import { esquemaId } from '../publicaciones/publicaciones.schemas.js';
import { type ArchivoEvidencia, EvidenciasService } from './evidencias.service.js';
import { MensajesService } from './mensajes.service.js';
import {
  type DatosMensaje,
  type DatosReclamar,
  type DatosResolver,
  esquemaMensaje,
  esquemaReclamar,
  esquemaResolver,
} from './reclamaciones.schemas.js';
import { ReclamacionesService } from './reclamaciones.service.js';

// Todas las rutas necesitan sesión. Quién puede qué (autor, reclamante, las dos
// partes) lo decide cada servicio, porque no son roles sino relaciones (§2).
@Autenticado()
@Controller()
export class ReclamacionesController {
  constructor(
    private readonly reclamaciones: ReclamacionesService,
    private readonly mensajes: MensajesService,
    private readonly evidencias: EvidenciasService,
  ) {}

  // RF-18: reclamar un ENCONTRADO describiendo el detalle reservado.
  // Acepta JSON o multipart/form-data con una foto de evidencia opcional (campo "foto").
  // multer solo actúa si llega multipart; corta antes de leer todo si pasa de 5 MB (→ 413).
  @Post('publicaciones/:id/reclamaciones')
  @UseInterceptors(
    FileInterceptor('foto', { limits: { fileSize: MAX_BYTES, files: 1, fields: 5 } }),
  )
  reclamar(
    @Param('id', new ValidacionZod(esquemaId)) id: number,
    @Body(new ValidacionZod(esquemaReclamar)) datos: DatosReclamar,
    @UploadedFile() foto: ArchivoEvidencia | undefined,
    @UsuarioActual() usuario: UsuarioSesion,
  ) {
    return this.evidencias.reclamar({
      id_publicacion: id,
      id_reclamante: usuario.id,
      ...datos,
      foto,
    });
  }

  // La foto de evidencia: solo las dos partes (no es pública, a diferencia del catálogo).
  @Get('reclamaciones/evidencias/:archivo')
  async evidencia(
    @Param('archivo') archivo: string,
    @UsuarioActual() usuario: UsuarioSesion,
    @Res({ passthrough: true }) res: Response,
  ) {
    const imagen = await this.evidencias.leer(archivo, usuario.id);
    res.set({
      'Content-Type': imagen.tipo,
      // "private": ningún proxy intermedio la guarda; solo el navegador de quien la pidió.
      'Cache-Control': 'private, max-age=3600',
      'X-Content-Type-Options': 'nosniff',
    });
    return new StreamableFile(imagen.contenido);
  }

  // RF-19: el autor ve las respuestas junto al detalle reservado.
  @Get('publicaciones/:id/reclamaciones')
  deMiPublicacion(
    @Param('id', new ValidacionZod(esquemaId)) id: number,
    @UsuarioActual() usuario: UsuarioSesion,
  ) {
    return this.reclamaciones.paraElAutor(id, usuario.id);
  }

  // Ficha para las dos partes: quién es quién y en qué va la entrega (pantalla del chat).
  @Get('reclamaciones/:id')
  detalle(
    @Param('id', new ValidacionZod(esquemaId)) id: number,
    @UsuarioActual() usuario: UsuarioSesion,
  ) {
    return this.reclamaciones.detalle(id, usuario.id);
  }

  // RF-19/20: aceptar (abre el chat) o rechazar (autor). CANCELAR: cualquiera de las partes.
  @HttpCode(HttpStatus.NO_CONTENT)
  @Patch('reclamaciones/:id')
  async resolver(
    @Param('id', new ValidacionZod(esquemaId)) id: number,
    @Body(new ValidacionZod(esquemaResolver)) datos: DatosResolver,
    @UsuarioActual() usuario: UsuarioSesion,
    @Ip() ip: string,
  ): Promise<void> {
    if (datos.decision === 'CANCELAR') {
      await this.reclamaciones.cancelar(id, usuario.id, ip);
    } else {
      await this.reclamaciones.resolver(id, usuario.id, datos.decision, ip);
    }
  }

  // RF-20 · §6.4: el chat de las dos partes.
  @Get('reclamaciones/:id/mensajes')
  hilo(
    @Param('id', new ValidacionZod(esquemaId)) id: number,
    @UsuarioActual() usuario: UsuarioSesion,
  ) {
    return this.mensajes.listar(id, usuario.id);
  }

  @Post('reclamaciones/:id/mensajes')
  enviar(
    @Param('id', new ValidacionZod(esquemaId)) id: number,
    @Body(new ValidacionZod(esquemaMensaje)) datos: DatosMensaje,
    @UsuarioActual() usuario: UsuarioSesion,
  ) {
    return this.mensajes.enviar(id, usuario.id, datos.contenido);
  }

  // RF-21 · §6.5: cada parte confirma; con las dos, ENTREGADA.
  @HttpCode(HttpStatus.OK)
  @Post('reclamaciones/:id/entrega')
  confirmarEntrega(
    @Param('id', new ValidacionZod(esquemaId)) id: number,
    @UsuarioActual() usuario: UsuarioSesion,
    @Ip() ip: string,
  ) {
    return this.reclamaciones.confirmarEntrega(id, usuario.id, ip);
  }
}
