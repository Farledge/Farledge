import { Service, type Context, type Disposable } from 'cordis'
import type { ComponentType } from 'react'

export interface SlotIconProps {
  size?: number
  className?: string
  strokeWidth?: number
}

export interface SidebarViewDef {
  id: string
  title: string
  icon: ComponentType<SlotIconProps>
  order: number
  component: ComponentType
}

export interface BottomPanelViewDef {
  id: string
  title: string
  order: number
  component: ComponentType
}

export interface StatusBarItemDef {
  id: string
  align: 'left' | 'right'
  order: number
  component: ComponentType
}

export interface UiSlotsSnapshot {
  sidebar: SidebarViewDef[]
  bottom: BottomPanelViewDef[]
  status: StatusBarItemDef[]
  bottomOpen: boolean
  activeBottomId: string | null
}

const EMPTY: UiSlotsSnapshot = {
  sidebar: [],
  bottom: [],
  status: [],
  bottomOpen: false,
  activeBottomId: null,
}

export class UiSlotService extends Service {
  private readonly sidebar = new Map<string, SidebarViewDef>()
  private readonly bottom = new Map<string, BottomPanelViewDef>()
  private readonly status = new Map<string, StatusBarItemDef>()
  private bottomOpen = false
  private activeBottomId: string | null = null
  private snapshot: UiSlotsSnapshot = EMPTY
  private readonly listeners = new Set<() => void>()
  private readonly sidebarRequests = new Set<(viewId: string) => void>()

  constructor(ctx: Context) {
    super(ctx, 'uiSlots')
  }

  /**
   * Programmatic sidebar navigation: the shell (App) listens and opens/focuses
   * the requested view even when the sidebar is collapsed or showing another view.
   */
  requestSidebarView(viewId: string): void {
    if (!this.sidebar.has(viewId)) return
    for (const listener of [...this.sidebarRequests]) {
      try {
        listener(viewId)
      } catch (error) {
        console.error('[farledge] sidebar request listener failed', error)
      }
    }
  }

  onSidebarRequest(listener: (viewId: string) => void): Disposable {
    this.sidebarRequests.add(listener)
    return () => {
      this.sidebarRequests.delete(listener)
    }
  }

  registerSidebarView(view: SidebarViewDef): Disposable {
    return this.ctx.effect(() => {
      this.sidebar.set(view.id, view)
      this.bump()
      return () => {
        if (this.sidebar.get(view.id) === view) this.sidebar.delete(view.id)
        this.bump()
      }
    }, `sidebarView(${view.id})`)
  }

  registerBottomPanel(view: BottomPanelViewDef): Disposable {
    return this.ctx.effect(() => {
      this.bottom.set(view.id, view)
      if (!this.activeBottomId) this.activeBottomId = view.id
      this.bump()
      return () => {
        if (this.bottom.get(view.id) === view) this.bottom.delete(view.id)
        if (this.activeBottomId === view.id) {
          const sorted = [...this.bottom.values()].sort(
            (a, b) => a.order - b.order || a.id.localeCompare(b.id),
          )
          this.activeBottomId = sorted[0]?.id ?? null
        }
        if (this.bottom.size === 0) this.bottomOpen = false
        this.bump()
      }
    }, `bottomPanel(${view.id})`)
  }

  // ---- bottom panel visibility / active tab --------------------------------

  openBottomPanel(id: string): void {
    if (!this.bottom.has(id)) return
    if (this.bottomOpen && this.activeBottomId === id) return
    this.bottomOpen = true
    this.activeBottomId = id
    this.bump()
  }

  closeBottomPanel(): void {
    if (!this.bottomOpen) return
    this.bottomOpen = false
    this.bump()
  }

  /**
   * With no id: toggles the currently active bottom panel.
   * With an id: folds/unfolds that panel (like a sidebar icon).
   */
  toggleBottomPanel(id?: string): void {
    if (this.bottom.size === 0) return
    if (id !== undefined) {
      if (!this.bottom.has(id)) return
      if (this.bottomOpen && this.activeBottomId === id) {
        this.bottomOpen = false
      } else {
        this.bottomOpen = true
        this.activeBottomId = id
      }
      this.bump()
      return
    }
    if (this.bottomOpen) {
      this.bottomOpen = false
    } else {
      if (!this.activeBottomId || !this.bottom.has(this.activeBottomId)) {
        const sorted = [...this.bottom.values()].sort(
          (a, b) => a.order - b.order || a.id.localeCompare(b.id),
        )
        this.activeBottomId = sorted[0]?.id ?? null
      }
      if (!this.activeBottomId) return
      this.bottomOpen = true
    }
    this.bump()
  }

  registerStatusItem(item: StatusBarItemDef): Disposable {
    return this.ctx.effect(() => {
      this.status.set(item.id, item)
      this.bump()
      return () => {
        if (this.status.get(item.id) === item) this.status.delete(item.id)
        this.bump()
      }
    }, `statusItem(${item.id})`)
  }

  private bump(): void {
    this.snapshot = {
      sidebar: [...this.sidebar.values()].sort((a, b) => a.order - b.order || a.id.localeCompare(b.id)),
      bottom: [...this.bottom.values()].sort((a, b) => a.order - b.order || a.id.localeCompare(b.id)),
      status: [...this.status.values()].sort(
        (a, b) =>
          a.align.localeCompare(b.align) || a.order - b.order || a.id.localeCompare(b.id),
      ),
      bottomOpen: this.bottomOpen,
      activeBottomId: this.activeBottomId,
    }
    for (const listener of [...this.listeners]) listener()
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  getSnapshot = (): UiSlotsSnapshot => this.snapshot
}
