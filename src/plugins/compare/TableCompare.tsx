import { useMemo, useState } from 'react'
import type { Comparison } from '../../core/ipc/checkpoints'
import { countOf } from '../../lib/checkpointText'
import { parseDelimited } from '../viewer-table/parseDelimited'
import { compareTables, type ComparedColumn, type ComparedRow } from './tableChanges'
import { textOf } from './versions'

const ROW_STEP = 300

const ROW_STYLES: Record<ComparedRow['state'], { label: string; cell: string }> = {
  same: { label: '', cell: '' },
  edited: { label: 'Edited', cell: '' },
  added: { label: 'Added', cell: 'bg-success/10' },
  removed: { label: 'Removed', cell: 'bg-danger/10 text-muted line-through' },
}

const COLUMN_STYLES: Record<ComparedColumn['state'], string> = {
  same: '',
  added: 'bg-success/10',
  removed: 'bg-danger/10 text-muted line-through',
}

/** One table with the changes in place, because wide tables do not fit side by side. */
export function TableCompare({
  comparison,
  extension,
}: {
  comparison: Comparison
  extension: string | null
}) {
  const [onlyChanges, setOnlyChanges] = useState(true)
  const [limit, setLimit] = useState(ROW_STEP)
  const { columns, rows } = useMemo(() => {
    const delimiter = extension?.toLowerCase() === 'tsv' ? '\t' : ','
    return compareTables(
      parseDelimited(textOf(comparison.before), delimiter),
      parseDelimited(textOf(comparison.after), delimiter),
    )
  }, [comparison, extension])
  const changed = useMemo(() => rows.filter((row) => row.state !== 'same'), [rows])

  const count = (state: ComparedRow['state']) =>
    changed.reduce((total, row) => (row.state === state ? total + 1 : total), 0)
  const columnChanges = columns.filter((column) => column.state !== 'same').length
  const renamed = columns.filter(
    (column) => column.state === 'same' && column.before !== column.after,
  ).length
  const summary = [
    [count('edited'), 'row edited', 'rows edited'],
    [count('added'), 'row added', 'rows added'],
    [count('removed'), 'row removed', 'rows removed'],
    [columnChanges, 'column added or removed', 'columns added or removed'],
    [renamed, 'column renamed', 'columns renamed'],
  ] as const
  const parts = summary
    .filter(([total]) => total > 0)
    .map(([total, one, many]) => countOf(total, one, many))

  const shown = onlyChanges ? changed : rows
  return (
    <div className="flex h-full flex-col">
      <div className="flex min-h-8 shrink-0 items-center justify-between gap-3 border-b border-border px-4 py-1 text-[11px] text-muted">
        <span className="min-w-0 tabular-nums">
          {parts.length > 0 ? parts.join(' · ') : 'No cell is different'}
        </span>
        <label className="inline-flex shrink-0 items-center gap-1.5">
          <input
            type="checkbox"
            checked={onlyChanges}
            onChange={(event) => {
              setOnlyChanges(event.target.checked)
              setLimit(ROW_STEP)
            }}
            className="accent-[#6ea8fe]"
          />
          Only changed rows
        </label>
      </div>
      <div className="min-h-0 flex-1 overflow-auto">
        <table className="w-max min-w-full border-separate border-spacing-0 text-left text-[11.5px]">
          <thead>
            <tr>
              <th
                scope="col"
                className="sticky top-0 z-10 border-r border-b border-border bg-[#15181e] px-3 py-2 text-[10.5px] font-medium text-faint"
              >
                Row
              </th>
              {columns.map((column, index) => (
                <th
                  key={index}
                  scope="col"
                  className="sticky top-0 z-10 border-r border-b border-border bg-[#15181e] p-0 text-[11px] font-medium text-muted"
                >
                  <div className={`max-w-[280px] truncate px-3 py-2 ${COLUMN_STYLES[column.state]}`}>
                    {column.state === 'same' && column.before !== column.after ? (
                      <Edited before={column.before} after={column.after} />
                    ) : (
                      (column.state === 'removed' ? column.before : column.after) ||
                      `Column ${index + 1}`
                    )}
                  </div>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {shown.slice(0, limit).map((row, rowIndex) => {
              const style = ROW_STYLES[row.state]
              return (
                <tr key={rowIndex}>
                  <td className="border-r border-b border-border px-3 py-1.5 align-top whitespace-nowrap text-faint tabular-nums">
                    {row.number}
                    {style.label && <span className="ml-1.5 text-muted">{style.label}</span>}
                  </td>
                  {row.cells.map((cell, index) => (
                    <td
                      key={index}
                      className={`selectable border-r border-b border-border/60 px-3 py-1.5 align-top ${
                        style.cell || COLUMN_STYLES[columns[index].state]
                      }`}
                    >
                      <div className="max-w-[420px] break-words whitespace-pre-wrap">
                        {cell.isEdited ? (
                          <Edited before={cell.before} after={cell.after} />
                        ) : row.state === 'removed' || columns[index].state === 'removed' ? (
                          cell.before
                        ) : (
                          cell.after
                        )}
                      </div>
                    </td>
                  ))}
                </tr>
              )
            })}
          </tbody>
        </table>
        {shown.length === 0 && (
          <p className="px-4 py-8 text-center text-[12px] text-muted">
            {rows.length === 0 ? 'Neither version has any rows.' : 'No row changed.'}
          </p>
        )}
        {shown.length > limit && (
          <button
            type="button"
            onClick={() => setLimit(limit + ROW_STEP)}
            className="m-3 rounded-md bg-white/[0.05] px-2.5 py-1 text-[11px] font-medium text-text/85 transition-colors hover:bg-white/[0.09]"
          >
            Show more ({(shown.length - limit).toLocaleString()} left)
          </button>
        )}
      </div>
    </div>
  )
}

function Edited({ before, after }: { before: string; after: string }) {
  return (
    <>
      <del className="text-danger">{before || '(empty)'}</del>{' '}
      <ins className="font-medium text-success no-underline">{after || '(empty)'}</ins>
    </>
  )
}
