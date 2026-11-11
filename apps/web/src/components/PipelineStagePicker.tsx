'use client';

export type PipelineStagePickerColumn = {
  key: string;
  name: string;
};

export function PipelineStagePicker({
  columns,
  onPickStage,
}: {
  columns: readonly PipelineStagePickerColumn[];
  onPickStage: (stageKey: string) => void;
}) {
  return (
    <label className="bc-stack bc-stage-picker">
      <span className="bc-muted">Jump to stage</span>
      <select
        className="bc-select"
        aria-label="Jump to pipeline stage"
        defaultValue=""
        onChange={(event) => {
          const key = event.target.value;
          if (key) onPickStage(key);
          event.target.value = '';
        }}
      >
        <option value="" disabled>
          Choose a stage
        </option>
        {columns.map((column) => (
          <option key={column.key} value={column.key}>
            {column.name}
          </option>
        ))}
      </select>
    </label>
  );
}
