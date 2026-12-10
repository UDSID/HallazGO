'use client';

import { useEffect, useRef } from 'react';

// Aviso de responsabilidad antes de empezar a chatear (reunión del 2026-12-10). Sale la
// primera vez que cada persona abre cada chat, y no se puede escribir sin aceptarlo.
// Que ya lo aceptó se recuerda en este navegador: en otro celular, lo vuelve a ver.
export function AvisoChat({ reclamacionId, miId }: { reclamacionId: number; miId: number }) {
  const dialogo = useRef<HTMLDialogElement>(null);
  const clave = `hg_aviso_chat_${miId}_${reclamacionId}`;

  useEffect(() => {
    let aceptado = false;
    try {
      aceptado = localStorage.getItem(clave) === 'si';
    } catch {
      // Sin almacenamiento (navegación privada): se muestra cada vez.
    }
    if (!aceptado && !dialogo.current?.open) dialogo.current?.showModal();
  }, [clave]);

  function aceptar() {
    try {
      localStorage.setItem(clave, 'si');
    } catch {
      // Igual que arriba.
    }
    dialogo.current?.close();
  }

  return (
    <dialog
      ref={dialogo}
      className="aviso-chat"
      aria-labelledby="aviso-chat-titulo"
      aria-describedby="aviso-chat-texto"
      // Escape no lo cierra: hay que pulsar "Entendido". onKeyDown hace falta además de
      // onCancel porque Chrome cierra igual al segundo Escape seguido.
      onCancel={(e) => e.preventDefault()}
      onKeyDown={(e) => {
        if (e.key === 'Escape') e.preventDefault();
      }}
    >
      <h2 id="aviso-chat-titulo">Antes de empezar</h2>
      <p id="aviso-chat-texto">
        Cuida los datos que compartes, como tu teléfono o información personal. A partir de este
        momento, los administradores de HallazGO no se hacen responsables del mal uso que los
        participantes den a la información compartida en este chat.
      </p>
      <button type="button" className="btn btn-primary" onClick={aceptar}>
        Entendido
      </button>
    </dialog>
  );
}
