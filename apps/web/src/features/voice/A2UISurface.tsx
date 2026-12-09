import { CheckSquare, ExternalLink, Square } from "lucide-react";

import type { A2UIActionVariant, A2UIComponent, A2UISurface, A2UITextTone } from "./a2ui";

function displayHostname(rawUrl: string): string {
  try {
    return new URL(rawUrl).hostname.replace(/^www\./, "");
  } catch {
    return rawUrl;
  }
}

export interface A2UIActionPayload {
  surfaceId: string;
  actionId: string;
  label: string;
}

export interface A2UISurfaceViewProps {
  surface: A2UISurface;
  onAction?: (action: A2UIActionPayload) => void;
}

function textToneClass(tone?: A2UITextTone): string {
  switch (tone) {
    case "muted":
      return "text-zinc-400";
    case "accent":
      return "text-sky-300";
    case "warning":
      return "text-amber-300";
    default:
      return "text-zinc-100/95";
  }
}

function actionVariantClass(variant?: A2UIActionVariant): string {
  switch (variant) {
    case "primary":
      return "bg-sky-500/20 text-sky-100 border-sky-400/40 hover:bg-sky-500/30";
    case "danger":
      return "bg-rose-500/20 text-rose-100 border-rose-400/40 hover:bg-rose-500/30";
    case "ghost":
      return "bg-transparent text-zinc-300 border-white/10 hover:bg-white/10 hover:text-zinc-100";
    default:
      return "bg-white/8 text-zinc-100 border-white/15 hover:bg-white/14";
  }
}

function A2UIComponentNode({
  component,
  surfaceId,
  onAction,
}: {
  component: A2UIComponent;
  surfaceId: string;
  onAction?: (action: A2UIActionPayload) => void;
}) {
  switch (component.type) {
    case "card":
      return (
        <div
          data-a2ui-type="card"
          className="rounded-lg border border-white/10 bg-black/25 p-2.5"
        >
          <div className="mb-1.5">
            <div className="text-[11px] font-semibold text-zinc-100">{component.title}</div>
            {component.subtitle ? (
              <div className="text-[10px] text-zinc-400">{component.subtitle}</div>
            ) : null}
          </div>
          {component.children.length > 0 ? (
            <div className="flex flex-col gap-2">
              {component.children.map((child, idx) => (
                <A2UIComponentNode
                  key={`${surfaceId}-card-${idx}`}
                  component={child}
                  surfaceId={surfaceId}
                  onAction={onAction}
                />
              ))}
            </div>
          ) : null}
        </div>
      );

    case "text":
      return (
        <p
          data-a2ui-type="text"
          className={`whitespace-pre-wrap break-words text-[11px] leading-snug ${textToneClass(component.tone)}`}
        >
          {component.content}
        </p>
      );

    case "metrics":
      return (
        <div
          data-a2ui-type="metrics"
          className="grid grid-cols-2 gap-1.5 sm:grid-cols-3"
        >
          {component.items.map((item, idx) => (
            <div
              key={`${surfaceId}-metric-${idx}`}
              className="rounded-md border border-white/8 bg-white/[0.03] px-2 py-1.5"
            >
              <div className="truncate text-[10px] text-zinc-400">{item.label}</div>
              <div className="mt-0.5 flex items-baseline gap-1">
                <span className="truncate text-xs font-semibold text-zinc-100">{item.value}</span>
                {item.delta ? (
                  <span className="truncate text-[10px] text-emerald-300">{item.delta}</span>
                ) : null}
              </div>
            </div>
          ))}
        </div>
      );

    case "table":
      return (
        <div
          data-a2ui-type="table"
          className="overflow-x-auto rounded-md border border-white/10"
        >
          <table className="w-full border-collapse text-left text-[11px]">
            <thead>
              <tr className="border-b border-white/10 bg-white/[0.04]">
                {component.columns.map((col, idx) => (
                  <th
                    key={`${surfaceId}-col-${idx}`}
                    className="px-2 py-1 font-medium text-zinc-300"
                  >
                    {col}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {component.rows.map((row, rowIdx) => (
                <tr
                  key={`${surfaceId}-row-${rowIdx}`}
                  className="border-b border-white/5 last:border-b-0"
                >
                  {row.map((cell, cellIdx) => (
                    <td
                      key={`${surfaceId}-cell-${rowIdx}-${cellIdx}`}
                      className="px-2 py-1 text-zinc-200"
                    >
                      {cell}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );

    case "checklist":
      return (
        <ul data-a2ui-type="checklist" className="flex flex-col gap-1">
          {component.items.map((item, idx) => (
            <li
              key={item.id ?? `${surfaceId}-check-${idx}`}
              className="flex items-start gap-1.5 text-[11px] text-zinc-200"
            >
              {item.checked ? (
                <CheckSquare className="mt-0.5 size-3.5 shrink-0 text-emerald-400" aria-hidden />
              ) : (
                <Square className="mt-0.5 size-3.5 shrink-0 text-zinc-500" aria-hidden />
              )}
              <span className={item.checked ? "text-zinc-400 line-through" : "text-zinc-100"}>
                {item.label}
              </span>
            </li>
          ))}
        </ul>
      );

    case "code":
      return (
        <div
          data-a2ui-type="code"
          className="overflow-hidden rounded-md border border-white/10 bg-zinc-950/90"
        >
          {component.language ? (
            <div className="border-b border-white/8 px-2 py-0.5 text-[10px] font-medium uppercase tracking-wide text-zinc-500">
              {component.language}
            </div>
          ) : null}
          <pre className="overflow-x-auto p-2 font-mono text-[11px] leading-relaxed text-zinc-200">
            <code>{component.code}</code>
          </pre>
        </div>
      );

    case "actions":
      return (
        <div data-a2ui-type="actions" className="flex flex-wrap gap-1.5 pt-0.5">
          {component.items.map((action) => (
            <button
              key={action.id}
              type="button"
              disabled={action.disabled === true}
              data-a2ui-action-id={action.id}
              onClick={() => {
                if (action.disabled === true) return;
                onAction?.({
                  surfaceId,
                  actionId: action.id,
                  label: action.label,
                });
              }}
              className={`inline-flex items-center rounded-md border px-2 py-1 text-[11px] font-medium transition disabled:pointer-events-none disabled:opacity-45 ${actionVariantClass(action.variant)}`}
            >
              {action.label}
            </button>
          ))}
        </div>
      );

    case "links":
      return (
        <div data-a2ui-type="links" className="flex flex-col gap-1.5">
          {component.items.map((link, idx) => (
            <a
              key={`${surfaceId}-link-${idx}`}
              href={link.url}
              target="_blank"
              rel="noopener noreferrer"
              className="group flex items-start justify-between gap-2 rounded-md border border-white/10 bg-white/[0.04] px-2.5 py-1.5 text-left transition hover:border-sky-400/40 hover:bg-sky-500/10"
            >
              <div className="min-w-0 flex-1">
                <div className="truncate text-[11px] font-medium text-sky-200 group-hover:text-sky-100">
                  {link.label}
                </div>
                {link.description ? (
                  <div className="mt-0.5 line-clamp-2 text-[10px] text-zinc-400">
                    {link.description}
                  </div>
                ) : null}
                <div className="mt-0.5 truncate text-[10px] text-zinc-500">
                  {displayHostname(link.url)}
                </div>
              </div>
              <ExternalLink
                className="mt-0.5 size-3 shrink-0 text-zinc-400 transition group-hover:text-sky-200"
                aria-hidden
              />
            </a>
          ))}
        </div>
      );

    case "images":
      return (
        <div
          data-a2ui-type="images"
          className={`grid gap-2 ${component.items.length === 1 ? "grid-cols-1" : "grid-cols-2 sm:grid-cols-3"}`}
        >
          {component.items.map((img, idx) => (
            <a
              key={`${surfaceId}-image-${idx}`}
              href={img.sourceUrl ?? img.url}
              target="_blank"
              rel="noopener noreferrer"
              className="group overflow-hidden rounded-md border border-white/10 bg-zinc-950/70 transition hover:border-sky-400/40"
            >
              <img
                src={img.url}
                alt={img.alt}
                loading="lazy"
                referrerPolicy="no-referrer"
                className="aspect-video w-full bg-zinc-900 object-cover transition duration-200 group-hover:scale-[1.02]"
              />
              {img.caption ? (
                <div className="truncate px-2 py-1 text-[10px] text-zinc-300">
                  {img.caption}
                </div>
              ) : null}
            </a>
          ))}
        </div>
      );
  }
}

export function A2UISurfaceView({ surface, onAction }: A2UISurfaceViewProps) {
  return (
    <div
      data-slot="a2ui-surface"
      data-surface-id={surface.surfaceId}
      className="mt-2 flex flex-col gap-2 rounded-lg border border-white/10 bg-zinc-950/55 p-2"
    >
      {surface.title ? (
        <div className="text-[11px] font-semibold tracking-tight text-zinc-200">
          {surface.title}
        </div>
      ) : null}
      {surface.components.map((component, idx) => (
        <A2UIComponentNode
          key={`${surface.surfaceId}-root-${idx}`}
          component={component}
          surfaceId={surface.surfaceId}
          onAction={onAction}
        />
      ))}
    </div>
  );
}
