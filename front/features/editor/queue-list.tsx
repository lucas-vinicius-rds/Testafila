"use client";

import { useState } from "react";
import type { QueueChain } from "@testafila/core/contracts/project";
import { Plus, Trash } from "@phosphor-icons/react/dist/ssr";

type Props = {
  queues: QueueChain[];
  activeId: string | null;
  onActivate: (queue: QueueChain) => void;
  onRename: (queue: QueueChain, name: string) => void;
  onSpacing: (queue: QueueChain, spacingMeters: number) => void;
  onRemove: (queue: QueueChain) => void;
  onNew: () => void;
};

function QueueRow({ queue, active, onActivate, onRename, onSpacing, onRemove }: Omit<Props, "queues" | "activeId" | "onNew"> & { queue: QueueChain; active: boolean }) {
  const [name, setName] = useState(queue.name);
  const [confirming, setConfirming] = useState(false);
  const count = queue.personIds.length;
  return (
    <li className={active ? "queue-list-row active" : "queue-list-row"}>
      <button
        type="button"
        className="queue-list-pick"
        onClick={() => onActivate(queue)}
        aria-pressed={active}
        aria-label={`Usar ${queue.name}: +1 e Preencher passam a valer para ela`}
      >
        <span className="queue-list-dot" aria-hidden="true" />
        <span>{count === 1 ? "1 pessoa" : `${count} pessoas`}</span>
      </button>
      <input
        className="queue-list-name"
        value={name}
        maxLength={40}
        aria-label={`Nome da ${queue.name}`}
        onFocus={() => onActivate(queue)}
        onChange={(event) => setName(event.target.value)}
        onBlur={() => { if (name.trim() && name.trim() !== queue.name) onRename(queue, name); else setName(queue.name); }}
        onKeyDown={(event) => { if (event.key === "Enter") event.currentTarget.blur(); if (event.key === "Escape") { setName(queue.name); event.currentTarget.blur(); } }}
      />
      <select
        className="queue-list-spacing"
        value={queue.spacingMeters}
        aria-label={`Espaçamento da ${queue.name}`}
        onChange={(event) => onSpacing(queue, Number(event.target.value))}
      >
        <option value="0.5">0,5 m</option>
        <option value="0.8">0,8 m</option>
        <option value="1">1,0 m</option>
      </select>
      {confirming ? (
        <span className="queue-list-confirm">
          <button className="queue-danger-button" type="button" onClick={() => { setConfirming(false); onRemove(queue); }}>Apagar</button>
          <button className="button-quiet" type="button" onClick={() => setConfirming(false)}>Cancelar</button>
        </span>
      ) : (
        <button className="button-quiet queue-list-remove" type="button" onClick={() => setConfirming(true)} aria-label={`Apagar ${queue.name} e as suas pessoas`} title="Apagar a fila e as suas pessoas">
          <Trash size={16} weight="bold" aria-hidden="true" />
        </button>
      )}
    </li>
  );
}

/** Filas do projeto. A fila ativa recebe +1 e Preencher. */
export function QueueList({ queues, activeId, onActivate, onRename, onSpacing, onRemove, onNew }: Props) {
  return (
    <section className="queue-list" aria-label="Filas do projeto">
      <div className="queue-list-head">
        <h3>{queues.length === 1 ? "1 fila" : `${queues.length} filas`}</h3>
        <button type="button" className="button-secondary" onClick={onNew}>
          <Plus size={16} weight="bold" aria-hidden="true" />
          <span>Nova fila</span>
        </button>
      </div>
      <ol>
        {queues.map((queue) => (
          <QueueRow
            key={`${queue.id}-${queue.name}`}
            queue={queue}
            active={queue.id === activeId}
            onActivate={onActivate}
            onRename={onRename}
            onSpacing={onSpacing}
            onRemove={onRemove}
          />
        ))}
      </ol>
    </section>
  );
}
