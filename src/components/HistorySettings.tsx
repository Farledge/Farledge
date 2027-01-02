import { useEffect } from 'react'
import { useCordis, useHistory } from '../core/hooks/useCordis'
import { countOf } from '../lib/checkpointText'
import { basename, formatBytes } from '../lib/format'
import { OperationProgress } from '../plugins/checkpoints/parts'
import { FieldRow, SegmentedControl, SettingsSection, ToggleSwitch } from './SettingsControls'

const MB = 1024 ** 2
const FILE_OPTIONS = [10, 50, 100, 200].map((size) => ({
  value: String(size * MB),
  label: `${size} MB`,
}))

const BUTTON =
  'inline-flex items-center gap-1.5 rounded-lg border border-border bg-white/[0.03] px-2.5 py-1.5 text-[11.5px] font-medium text-muted transition-colors enabled:hover:bg-white/[0.06] enabled:hover:text-text disabled:opacity-40'

export function StorageSettings() {
  const ctx = useCordis()
  const { dataFolder, move, moveError } = useHistory()

  useEffect(() => {
    void ctx.history.refreshDataFolder()
  }, [ctx])

  return (
    <SettingsSection
      title="Storage"
      description="Where Farledge keeps the histories of your projects. They can grow large."
    >
      {dataFolder && (
        <FieldRow label="Data folder">
          {dataFolder.isMissing && (
            <button
              type="button"
              className={BUTTON}
              disabled={move !== null}
              onClick={() => void ctx.history.refreshDataFolder()}
            >
              Try again
            </button>
          )}
          <button
            type="button"
            className={BUTTON}
            disabled={move !== null}
            onClick={() => void ctx.history.chooseDataFolder()}
          >
            Change…
          </button>
          {!dataFolder.isDefault && (
            <button
              type="button"
              className={BUTTON}
              disabled={move !== null}
              onClick={() => void ctx.history.resetDataFolder()}
            >
              Reset…
            </button>
          )}
        </FieldRow>
      )}
      {dataFolder && (
        <p className="selectable font-mono text-[11px] break-all text-muted">{dataFolder.path}</p>
      )}
      {dataFolder?.isMissing && (
        <p role="alert" className="text-[11px] leading-relaxed text-warning">
          This folder is not available. If it is on a drive, connect it and try again. Until then, no
          versions are saved. If you choose another folder, the histories here are not moved.
        </p>
      )}
      {dataFolder?.leftover && (
        <p className="text-[11px] leading-relaxed text-muted">
          The old copy in {dataFolder.leftover} could not be deleted yet. Farledge will try again.
        </p>
      )}
      {moveError && (
        <p role="alert" className="text-[11px] text-danger">
          {moveError}
        </p>
      )}
      {move && (
        <div className="overflow-hidden rounded-lg border border-border">
          <OperationProgress operation={move} onCancel={() => ctx.history.cancelMove()} />
        </div>
      )}
    </SettingsSection>
  )
}

export function HistorySettings() {
  const ctx = useCordis()
  const { settings, settingsError, root, overview, loadError, operation, actionError } =
    useHistory()

  useEffect(() => {
    if (root) void ctx.history.refresh(root)
  }, [ctx, root])

  const isBusy = operation !== null
  const error = actionError ?? loadError

  return (
    <SettingsSection
      title="History"
      description="Saved versions of your files, for projects that don’t use Git. Not all files are included."
    >
      {settingsError && (
        <p role="alert" className="text-[11px] text-danger">
          {settingsError}
        </p>
      )}
      {settings && (
        <FieldRow
          label="Largest file"
          description="Larger files are not included in new versions. Applies to every project."
        >
          <SegmentedControl
            label="Largest file to include"
            value={String(settings.maxFile)}
            options={FILE_OPTIONS}
            onChange={(bytes) => void ctx.history.updateSettings({ maxFile: Number(bytes) })}
          />
        </FieldRow>
      )}

      {root && (overview || error) && (
        <div className="rounded-xl border border-border/80 bg-app/35 p-3.5">
          <div className="mb-3 flex items-baseline justify-between gap-2">
            <h3 className="truncate text-[12px] font-semibold text-text" title={root}>
              {basename(root)}
            </h3>
            <span className="shrink-0 text-[10.5px] text-faint">This project</span>
          </div>
          <div className="flex flex-col gap-3">
            {error && (
              <p role="alert" className="text-[11px] text-danger">
                {error}
              </p>
            )}
            {overview?.usesGit && (
              <p className="text-[11px] leading-relaxed text-muted">
                This project uses Git, so Farledge saves no versions of it.
              </p>
            )}
            {overview && !overview.usesGit && (
              <FieldRow
                label="Keep history"
                description={
                  overview.hasIgnoreFile || overview.isOn
                    ? 'When off, no new versions are saved. Saved ones are kept.'
                    : 'Turning this on adds a .gitignore file to the folder, which lists what to leave out.'
                }
              >
                <ToggleSwitch
                  label="Keep history of this project"
                  checked={overview.isOn}
                  onChange={(on) => void (on ? ctx.history.turnOn() : ctx.history.turnOff())}
                />
              </FieldRow>
            )}
            {overview && (overview.versions.length > 0 || overview.problem) && (
              <FieldRow
                label="Space used"
                description={
                  overview.problem ??
                  `${formatBytes(overview.usedBytes)} in ${countOf(overview.versions.length, 'version')}. Kept until you delete them.`
                }
              >
                <button
                  type="button"
                  className={BUTTON}
                  disabled={isBusy || overview.versions.length < 2}
                  onClick={() => {
                    ctx.settings.close()
                    ctx.uiSlots.requestSidebarView('history')
                    ctx.history.chooseOld(true)
                  }}
                >
                  Delete old versions…
                </button>
                <button
                  type="button"
                  className={BUTTON}
                  disabled={isBusy}
                  onClick={() => void ctx.history.deleteAll()}
                >
                  Delete history…
                </button>
              </FieldRow>
            )}
          </div>
        </div>
      )}
    </SettingsSection>
  )
}
