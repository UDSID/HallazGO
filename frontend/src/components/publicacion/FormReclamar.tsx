'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { errorDeCampo, llamarApi } from '@/lib/api/cliente';

// RF-18: el reclamante describe el detalle que el autor no publicó.
export function FormReclamar({
  publicacionId,
  autor,
  pista,
}: {
  publicacionId: number;
  autor: string;
  pista?: string | null;
}) {
  const router = useRouter();
  const [abierto, setAbierto] = useState(false);
  const [enviando, setEnviando] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [listo, setListo] = useState(false);

  async function enviar(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    // Si no eligieron foto, el navegador igual manda un archivo vacío: se quita.
    const foto = f.get('foto');
    if (!(foto instanceof File) || foto.size === 0) f.delete('foto');
    setEnviando(true);
    setError(null);
    try {
      await llamarApi(`/api/publicaciones/${publicacionId}/reclamaciones`, {
        metodo: 'POST',
        formData: f,
      });
      setListo(true);
      router.refresh();
    } catch (err) {
      setError(err);
    } finally {
      setEnviando(false);
    }
  }

  if (listo) {
    return (
      <p className="note note-ok" role="status">
        Reclamación enviada. {autor} recibirá un aviso y revisará tu respuesta.
      </p>
    );
  }

  if (!abierto) {
    return (
      <button type="button" className="btn btn-primary btn-big" onClick={() => setAbierto(true)}>
        Es mío, quiero reclamarlo
      </button>
    );
  }

  return (
    <form method="post" onSubmit={enviar} className="panel stack" noValidate>
      <h3>Reclamar este objeto</h3>
      <p className="muted small">
        Quien lo encontró guardó un detalle que no aparece en la publicación. Descríbelo para
        demostrar que es tuyo.
      </p>
      {pista && (
        <p className="note note-info">
          <strong>Pista de {autor}:</strong> {pista}
        </p>
      )}
      <div>
        <label className="label" htmlFor="respuesta_detalle">
          Detalle distintivo
        </label>
        <textarea
          id="respuesta_detalle"
          name="respuesta_detalle"
          className="field"
          rows={3}
          maxLength={1000}
          required
          placeholder="Ej.: tiene un sticker en la parte de atrás"
          aria-invalid={!!errorDeCampo(error, 'respuesta_detalle')}
        />
        {errorDeCampo(error, 'respuesta_detalle') && (
          <p className="err">{errorDeCampo(error, 'respuesta_detalle')}</p>
        )}
      </div>
      <div>
        <label className="label" htmlFor="foto">
          Foto de evidencia (opcional)
        </label>
        <input
          id="foto"
          name="foto"
          type="file"
          accept="image/jpeg,image/png,image/webp"
          className="field"
          aria-describedby="foto-ayuda"
        />
        <p id="foto-ayuda" className="muted small">
          Una foto tuya con el objeto, la factura o la caja. JPG, PNG o WEBP de hasta 5 MB. Solo la
          verá {autor}.
        </p>
      </div>
      {error instanceof Error && !errorDeCampo(error, 'respuesta_detalle') && (
        <p className="note note-err" role="alert">
          {error.message}
        </p>
      )}
      <div className="row">
        <button type="submit" className="btn btn-primary" disabled={enviando}>
          {enviando ? 'Enviando…' : 'Enviar reclamación'}
        </button>
        <button type="button" className="btn" onClick={() => setAbierto(false)}>
          Cancelar
        </button>
      </div>
    </form>
  );
}
