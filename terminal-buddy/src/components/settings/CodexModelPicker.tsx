import { useRef } from 'react';
import { GripVertical, Plus, RefreshCw, Trash2 } from 'lucide-react';
import { CODEX_EFFORT_OPTIONS, DEFAULT_CODEX_EFFORT, type CodexModelVariant } from '../../services/tauri/codexProviders';
import { ModelCombobox } from '../shared/ModelCombobox';
import { useDragReorder } from '../shared/useDragReorder';

const buttonClass = 'claude-segment-btn';
const descriptionClass = 'codex-provider-description';

export function CodexModelPicker({ models, selected, defaultIndex, disabled, refreshing, onRefresh, onChange }: {
  models: string[];
  selected: CodexModelVariant[];
  defaultIndex: number;
  disabled: boolean;
  refreshing: boolean;
  onRefresh: () => void;
  onChange: (selected: CodexModelVariant[], defaultIndex: number) => void;
}) {
  const inputRefs = useRef<(HTMLInputElement | null)[]>([]);
  const rowKeySeed = useRef(0);
  const newRowKey = () => `codex-model-row-${++rowKeySeed.current}`;
  const rowKeysRef = useRef<string[]>(selected.map(() => newRowKey()));
  if (rowKeysRef.current.length !== selected.length) {
    const resized = rowKeysRef.current.slice(0, selected.length);
    while (resized.length < selected.length) resized.push(newRowKey());
    rowKeysRef.current = resized;
  }

  const update = (next: CodexModelVariant[], preferred = defaultIndex) => {
    const index = next[preferred]?.id.trim() ? preferred : next.findIndex(item => item.id.trim());
    onChange(next, index);
  };
  const { containerRef, startDrag, dragClass } = useDragReorder((from, to) => {
    const next = [...selected];
    const [moved] = next.splice(from, 1);
    if (!moved) return;
    next.splice(to, 0, moved);
    const nextKeys = [...rowKeysRef.current];
    const [movedKey] = nextKeys.splice(from, 1);
    if (movedKey) {
      nextKeys.splice(to, 0, movedKey);
      rowKeysRef.current = nextKeys;
    }
    update(next, next.indexOf(selected[defaultIndex]));
  });
  const changeRow = (index: number, patch: Partial<CodexModelVariant>) => {
    update(selected.map((item, i) => i === index ? { ...item, ...patch } : item));
  };
  const addRow = () => {
    rowKeysRef.current = [...rowKeysRef.current, newRowKey()];
    update([...selected, { id: '', effort: DEFAULT_CODEX_EFFORT }]);
    requestAnimationFrame(() => inputRefs.current[selected.length]?.focus());
  };
  const configuredCount = new Set(selected.filter(item => item.id.trim())
    .map(({ id, effort }) => JSON.stringify([id.trim(), effort]))).size;

  return (
    <div className="codex-model-picker">
      <div className="codex-model-picker-heading">
        <strong>模型配置</strong>
        <div className="codex-model-picker-tools">
          <button type="button" className={buttonClass} disabled={disabled} onClick={onRefresh}>
            <RefreshCw size={14} />{refreshing ? '更新中…' : '更新模型列表'}
          </button>
          <button type="button" className={buttonClass} disabled={disabled || selected.length >= 200} onClick={addRow}>
            <Plus size={14} />添加模型
          </button>
        </div>
      </div>
      {selected.length > 0 && <div className="codex-model-list" ref={containerRef}>
        {selected.map(({ id, effort }, index) => (
          <div className={`codex-model-entry model-drag-row${dragClass(index)}`} key={rowKeysRef.current[index] ?? index} data-drag-index={index}>
            <div className="codex-model-input-row">
              <span className="model-drag-handle" role="button" tabIndex={0} title="拖拽排序"
                aria-label={`拖拽排序模型 ${index + 1}`}
                onPointerDown={event => startDrag(event, index)}>
                <GripVertical size={14} aria-hidden="true" />
              </span>
              <ModelCombobox
                value={id}
                options={models}
                onChange={value => changeRow(index, { id: value })}
                ariaLabel={`模型 ID ${index + 1}`}
                disabled={disabled}
                inputRef={element => { inputRefs.current[index] = element; }}
              />
              <select className="codex-model-effort" aria-label={`模型推理等级 ${index + 1}`} title="推理等级"
                value={effort} disabled={disabled}
                onChange={event => changeRow(index, { effort: event.target.value })}>
                {CODEX_EFFORT_OPTIONS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
              </select>
              <button type="button" className={`${buttonClass}${index === defaultIndex ? ' active' : ''}`}
                disabled={disabled || !id.trim() || index === defaultIndex} onClick={() => update(selected, index)}>
                {index === defaultIndex ? '默认模型' : '设为默认'}
              </button>
              <button type="button" className={`${buttonClass} danger`} disabled={disabled} aria-label={`删除模型 ${index + 1}`}
                onClick={() => {
                  rowKeysRef.current = rowKeysRef.current.filter((_, i) => i !== index);
                  const next = selected.filter((_, i) => i !== index);
                  update(next, next.indexOf(selected[defaultIndex]));
                }}><Trash2 size={14} /></button>
            </div>
          </div>
        ))}
      </div>}
      {!selected.length && <p className={descriptionClass}>点击“添加模型”新增一行，可手动输入或从候选中选择。</p>}
      <p className={descriptionClass}>已配置 {configuredCount} 个启动项 · 候选模型 {models.length} 个。同一模型可以添加多行并选择不同推理档位，保存后可在右键菜单中分别启动。</p>
    </div>
  );
}
