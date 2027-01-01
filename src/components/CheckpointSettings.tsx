import { Plus, X } from 'lucide-react'
import { useCheckpoints, useCordis } from '../core/hooks/useCordis'
import { countOf } from '../lib/checkpointText'
import { basename, formatBytes } from '../lib/format'
import { FieldRow, SegmentedControl, SettingsSection, ToggleSwitch } from './SettingsControls'

const MB = 1024 ** 2
const GB = 1024 ** 3

function options(values: readonly number[], label: (value: number) => string) {
  return values.map((value) => ({ value: String(value), label: label(value) }))
}

const KEEP_OPTIONS = options([7, 30, 90], (days) => `${days} days`)
const SPACE_OPTIONS = options([GB, 5 * GB, 20 * GB, 50 * GB], formatBytes)
const FILE_OPTIONS = options([50 * MB, 200 * MB, GB, 4 * GB], formatBytes)

const BUTTON =
  'inline-flex items-center gap-1.5 rounded-lg border border-border bg-white/[0.03] px-2.5 py-1.5 text-[11.5px] font-medium text-muted transition-colors enabled:hover:bg-white/[0.06] enabled:hover:text-text disabled:opacity-40'

export function CheckpointSettings() {
  const ctx = useCordis()
  const { settings, settingsError, root, overview, operation, actionError } = useCheckpoints()
  const update = ctx.checkpoints

  return (
    <SettingsSection
      title="Checkpoints"
      description="Copies of your files from earlier, kept on this computer so you can put them back."
    >
      {settingsError && (
        <p role="alert" className="text-[11px] text-danger">
          {settingsError}
        </p>
      )}
      {settings && (
        <>
          <FieldRow
            label="Use checkpoints"
            description="When off, no new checkpoints are made. Existing ones can still be restored."
          >
            <ToggleSwitch
              label="Use checkpoints"
              checked={settings.enabled}
              onChange={(enabled) => void update.updateSettings({ enabled })}
            />
          </FieldRow>
          <FieldRow label="Keep for" description="Older checkpoints are removed automatically.">
            <SegmentedControl
              label="Keep checkpoints for"
              value={String(settings.keepDays)}
              options={KEEP_OPTIONS}
              onChange={(days) => void update.updateSettings({ keepDays: Number(days) })}
            />
          </FieldRow>
          <FieldRow
            label="Space per project"
            description="When it is full, the oldest checkpoints make room for new ones."
          >
            <SegmentedControl
              label="Space per project"
              value={String(settings.maxProject)}
              options={SPACE_OPTIONS}
              onChange={(bytes) => void update.updateSettings({ maxProject: Number(bytes) })}
            />
          </FieldRow>
          <FieldRow
            label="Largest file"
            description="Larger files are listed as not protected."
          >
            <SegmentedControl
              label="Largest file to save"
              value={String(settings.maxFile)}
              options={FILE_OPTIONS}
              onChange={(bytes) => void update.updateSettings({ maxFile: Number(bytes) })}
            />
          </FieldRow>
        </>
      )}

      {root && overview && (
        <div className="rounded-xl border border-border/80 bg-app/35 p-3.5">
          <div className="mb-3 flex items-baseline justify-between gap-2">
            <h3 className="truncate text-[12px] font-semibold text-text" title={root}>
              {basename(root)}
            </h3>
            <span className="shrink-0 text-[10.5px] text-faint">This project</span>
          </div>
          <div className="flex flex-col gap-3">
            {actionError && (
              <p role="alert" className="text-[11px] text-danger">
                {actionError}
              </p>
            )}
            <FieldRow label="Use checkpoints in this project">
              <ToggleSwitch
                label="Use checkpoints in this project"
                checked={overview.project.enabled}
                onChange={(enabled) => void update.setProjectEnabled(enabled)}
              />
            </FieldRow>
            <FieldRow
              label="Folders to skip"
              description="Git data, installed packages and caches are always skipped."
            >
              <button
                type="button"
                className={BUTTON}
                onClick={() => void update.addSkippedFolder()}
              >
                <Plus size={11.5} />
                Add folder…
              </button>
            </FieldRow>
            {overview.project.skip.length > 0 && (
              <ul className="flex flex-wrap gap-1.5">
                {overview.project.skip.map((folder) => (
                  <li
                    key={folder}
                    className="inline-flex h-6 max-w-full items-center gap-1 rounded-md border border-border bg-app/60 pr-0.5 pl-2 text-[11px] text-text/85"
                  >
                    <span className="truncate" title={folder}>
                      {folder}
                    </span>
                    <button
                      type="button"
                      aria-label={`Stop skipping ${folder}`}
                      title="Stop skipping"
                      onClick={() => void update.removeSkippedFolder(folder)}
                      className="rounded p-0.5 text-faint transition-colors hover:bg-white/[0.08] hover:text-text"
                    >
                      <X size={10} />
                    </button>
                  </li>
                ))}
              </ul>
            )}
            <FieldRow
              label="Space used"
              description={`${formatBytes(overview.usedBytes)} in ${countOf(overview.checkpoints.length, 'checkpoint')}`}
            >
              <button
                type="button"
                className={BUTTON}
                disabled={
                  operation !== null ||
                  (overview.checkpoints.length === 0 && overview.unreadable === 0)
                }
                onClick={() => void update.clear()}
              >
                Clear checkpoints…
              </button>
            </FieldRow>
          </div>
        </div>
      )}
    </SettingsSection>
  )
}
