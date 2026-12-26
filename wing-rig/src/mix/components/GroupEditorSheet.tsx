import { useEffect, useRef, useState } from 'react';
import { Check, Trash2, X } from 'lucide-react';
import { GROUP_COLOR_SWATCH_INDICES } from '../customGroups';
import type { MixCustomGroup, MixSourceInfo } from '../types';
import { getWingStageColor } from '../wingColors';

export interface GroupEditorSheetProps {
  open: boolean;
  /** Existing group when editing, or null when creating a new group */
  editingGroup: MixCustomGroup | null;
  sources: MixSourceInfo[];
  onSave: (group: MixCustomGroup) => void;
  onDelete?: (groupId: string) => void;
  onClose: () => void;
}

const SWIPE_DISMISS_THRESHOLD_PX = 56;

/**
 * Dark-glass WING-Q MCA Custom Group Editor bottom sheet.
 * Opens on "+ Add Group" or tapping any group strip's header.
 * Features:
 *   - Grab handle (swipe-down to dismiss), title ("New Group" / "Edit Group"), close X
 *   - GROUP NAME input with active WING color dot + color name label
 *   - COLOR picker: 12 authentic WING console color swatches (2 rows of 6) with active ring + check
 *   - CHANNELS · N SELECTED (40 Ch + 8 Aux): 2-column scrollable chip grid with generous right
 *     padding & stable scrollbar gutter so zero borders or checkmarks clip
 *   - Sticky footer: red-outline Delete Group (when editing) + primary Save Group
 */
export function GroupEditorSheet({
  open,
  editingGroup,
  sources,
  onSave,
  onDelete,
  onClose,
}: GroupEditorSheetProps) {
  const [name, setName] = useState(editingGroup?.name ?? '');
  const [col, setCol] = useState<number>(editingGroup?.col ?? 4);
  const [selectedIds, setSelectedIds] = useState<string[]>(editingGroup?.sourceIds ?? []);

  const dragStartRef = useRef<{ pointerId: number; startY: number } | null>(null);
  const [dragOffsetY, setDragOffsetY] = useState(0);
  const [isDragging, setIsDragging] = useState(false);
  const [entranceDone, setEntranceDone] = useState(false);

  useEffect(() => {
    if (!open) {
      dragStartRef.current = null;
      setDragOffsetY(0);
      setIsDragging(false);
      setEntranceDone(false);
      return;
    }
    setName(editingGroup?.name ?? '');
    setCol(editingGroup?.col ?? 4);
    setSelectedIds(editingGroup?.sourceIds ?? []);

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, editingGroup, onClose]);

  if (!open) return null;

  const isEditing = Boolean(editingGroup);
  const activeColor = getWingStageColor(col);
  const selectedSet = new Set(selectedIds);
  const canSave = name.trim().length > 0 && selectedIds.length > 0;

  const toggleSource = (sourceId: string) => {
    setSelectedIds((prev) =>
      prev.includes(sourceId) ? prev.filter((id) => id !== sourceId) : [...prev, sourceId],
    );
  };

  const handleSave = () => {
    if (!canSave) return;
    const id =
      editingGroup?.id ??
      `grp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    onSave({
      id,
      name: name.trim(),
      col,
      sourceIds: selectedIds,
    });
    onClose();
  };

  const handleDelete = () => {
    if (!editingGroup || !onDelete) return;
    onDelete(editingGroup.id);
    onClose();
  };

  const handleDragStart = (e: React.PointerEvent<HTMLDivElement>) => {
    e.currentTarget.setPointerCapture(e.pointerId);
    dragStartRef.current = { pointerId: e.pointerId, startY: e.clientY };
    setIsDragging(true);
    setEntranceDone(true);
  };

  const handleDragMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragStartRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    setDragOffsetY(Math.max(0, e.clientY - drag.startY));
  };

  const handleDragEnd = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragStartRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    const delta = Math.max(0, e.clientY - drag.startY);
    dragStartRef.current = null;
    setIsDragging(false);
    if (delta >= SWIPE_DISMISS_THRESHOLD_PX) {
      onClose();
      return;
    }
    setDragOffsetY(0);
  };

  return (
    <div
      className="mix-sheet-backdrop fixed inset-0 z-50 flex items-end justify-center bg-black/75 pt-[env(safe-area-inset-top)] pl-[env(safe-area-inset-left)] pr-[env(safe-area-inset-right)] backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      aria-label={isEditing ? 'Edit Group' : 'New Group'}
      data-testid="group-editor-sheet"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        data-testid="group-sheet-panel"
        style={{ transform: `translateY(${dragOffsetY}px)` }}
        onAnimationEnd={(e) => {
          if (e.target === e.currentTarget) setEntranceDone(true);
        }}
        className={`${['mix-sheet-panel', entranceDone ? 'mix-sheet-entered' : '', isDragging ? 'mix-sheet-dragging' : ''].filter(Boolean).join(' ')} flex w-full max-w-2xl max-h-[calc(86dvh-env(safe-area-inset-top))] flex-col rounded-t-3xl border-t border-white/12 bg-[#07070a]/96 shadow-2xl overflow-hidden`}
      >
        {/* Grab handle */}
        <div
          aria-hidden="true"
          onPointerDown={handleDragStart}
          onPointerMove={handleDragMove}
          onPointerUp={handleDragEnd}
          onPointerCancel={handleDragEnd}
          style={{ touchAction: 'none' }}
          className="flex shrink-0 cursor-grab justify-center pt-3 pb-1.5 active:cursor-grabbing"
        >
          <span className="h-1 w-10 rounded-full bg-white/25" />
        </div>

        {/* Sheet Header */}
        <div className="flex shrink-0 items-center justify-between border-b border-white/10 px-4 pt-1 pb-3">
          <h2 className="font-display text-lg font-semibold tracking-tight text-white">
            {isEditing ? 'Edit Group' : 'New Group'}
          </h2>
          <button
            type="button"
            aria-label="Close group editor"
            onClick={onClose}
            className="flex h-9 w-9 items-center justify-center rounded-full text-zinc-400 hover:bg-white/10 hover:text-white active:scale-95 transition cursor-pointer"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* Scrollable Body */}
        <div className="flex flex-1 min-h-0 flex-col px-4 pt-3.5 pb-2 overflow-hidden">
          {/* GROUP NAME */}
          <div className="shrink-0">
            <div className="flex items-center justify-between">
              <label
                htmlFor="group-name-input"
                className="font-mono text-[10px] font-bold tracking-widest text-zinc-400 uppercase"
              >
                GROUP NAME
              </label>
              <span className="inline-flex items-center gap-1.5 text-[11px] font-medium text-zinc-300">
                <span
                  aria-hidden="true"
                  className="h-2.5 w-2.5 rounded-full"
                  style={{ backgroundColor: activeColor.hex }}
                />
                <span>{activeColor.name}</span>
              </span>
            </div>
            <input
              id="group-name-input"
              data-testid="group-name-input"
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="e.g. Drums, Band, Vocals"
              maxLength={32}
              autoComplete="off"
              className="mt-1.5 w-full rounded-xl border border-white/12 bg-white/[0.04] px-3.5 py-2.5 text-sm font-medium text-white placeholder:text-zinc-500 focus:border-white/30 focus:outline-none"
            />
          </div>

          {/* COLOR picker: 12 WING console swatches (2 rows of 6) */}
          <div className="mt-3.5 shrink-0">
            <div className="font-mono text-[10px] font-bold tracking-widest text-zinc-400 uppercase">
              COLOR
            </div>
            <div
              role="radiogroup"
              aria-label="Group color"
              data-testid="group-color-picker"
              className="mt-2 grid grid-cols-6 gap-2.5"
            >
              {GROUP_COLOR_SWATCH_INDICES.map((swatchCol) => {
                const swatch = getWingStageColor(swatchCol);
                const active = swatchCol === col;
                return (
                  <button
                    key={swatchCol}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    aria-label={swatch.name}
                    title={swatch.name}
                    data-testid={`group-color-${swatchCol}`}
                    onClick={() => setCol(swatchCol)}
                    style={{
                      backgroundColor: swatch.hex,
                      boxShadow: active
                        ? `0 0 0 2px #07070a, 0 0 0 4px #ffffff, 0 0 12px ${swatch.glow}`
                        : undefined,
                    }}
                    className="flex h-8 w-full items-center justify-center rounded-xl transition active:scale-95 cursor-pointer"
                  >
                    {active && <Check className="h-4 w-4 stroke-[3] text-black" />}
                  </button>
                );
              })}
            </div>
          </div>

          {/* CHANNELS · N SELECTED (2-column scrollable chip grid with generous right gutter) */}
          <div className="mt-4 flex flex-1 min-h-0 flex-col">
            <div className="flex shrink-0 items-center justify-between">
              <span
                data-testid="group-channels-heading"
                className="font-mono text-[10px] font-bold tracking-widest text-zinc-400 uppercase"
              >
                CHANNELS · {selectedIds.length} SELECTED
              </span>
              <span className="font-mono text-[10px] text-zinc-500">
                40 Ch + 8 Aux
              </span>
            </div>

            <div
              data-testid="group-channel-grid"
              style={{ scrollbarGutter: 'stable' }}
              className="mt-2 flex-1 min-h-[150px] overflow-y-auto pr-4 pb-2"
            >
              <div className="grid grid-cols-2 gap-2">
                {sources.map((src) => {
                  const selected = selectedSet.has(src.id);
                  const srcColor = getWingStageColor(src.col);
                  const code = src.kind === 'aux' ? `A${src.index}` : `${src.index}`;
                  return (
                    <button
                      key={src.id}
                      type="button"
                      aria-pressed={selected}
                      data-testid={`group-channel-chip-${src.id}`}
                      onClick={() => toggleSource(src.id)}
                      style={
                        selected
                          ? {
                              borderColor: activeColor.rim,
                              backgroundColor: activeColor.bgTint,
                            }
                          : undefined
                      }
                      className={`flex min-h-[42px] min-w-0 items-center gap-2 rounded-xl border px-2.5 py-2 text-left transition active:scale-[0.98] cursor-pointer ${
                        selected
                          ? 'text-white'
                          : 'border-white/8 bg-white/[0.025] text-zinc-300 hover:bg-white/[0.06]'
                      } ${src.isUnused && !selected ? 'opacity-55' : ''}`}
                    >
                      <span
                        aria-hidden="true"
                        className="h-2.5 w-2.5 shrink-0 rounded-full"
                        style={{ backgroundColor: srcColor.hex }}
                      />
                      <span className="shrink-0 font-mono text-[10px] text-zinc-500">
                        {code}
                      </span>
                      <span className="min-w-0 flex-1 truncate text-xs font-medium">
                        {src.name}
                      </span>
                      <span
                        aria-hidden="true"
                        className={`flex h-4 w-4 shrink-0 items-center justify-center rounded-full border ${
                          selected
                            ? 'border-transparent text-black'
                            : 'border-white/15 bg-transparent'
                        }`}
                        style={selected ? { backgroundColor: activeColor.hex } : undefined}
                      >
                        {selected && <Check className="h-3 w-3 stroke-[3]" />}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          </div>
        </div>

        {/* Sticky Footer */}
        <div className="flex shrink-0 items-center justify-between gap-3 border-t border-white/10 bg-black/85 px-4 pt-3 pb-[calc(0.875rem+env(safe-area-inset-bottom))]">
          {isEditing && onDelete ? (
            <button
              type="button"
              data-testid="group-delete-button"
              onClick={handleDelete}
              className="inline-flex min-h-[42px] items-center gap-1.5 rounded-full border border-rose-500/45 bg-rose-500/10 px-4 py-2 text-xs font-semibold text-rose-300 hover:bg-rose-500/20 active:scale-95 transition cursor-pointer"
            >
              <Trash2 className="h-3.5 w-3.5" />
              <span>Delete Group</span>
            </button>
          ) : (
            <span />
          )}

          <button
            type="button"
            data-testid="group-save-button"
            disabled={!canSave}
            onClick={handleSave}
            style={
              canSave
                ? {
                    backgroundColor: activeColor.hex,
                    color: '#000000',
                  }
                : undefined
            }
            className={`inline-flex min-h-[42px] items-center justify-center rounded-full px-5 py-2 text-xs font-bold tracking-wide transition active:scale-95 ${
              canSave
                ? 'cursor-pointer hover:brightness-110'
                : 'cursor-not-allowed border border-white/10 bg-white/5 text-zinc-500'
            }`}
          >
            Save Group
          </button>
        </div>
      </div>
    </div>
  );
}
