import { lazyRouteComponent, Outlet, useRouterState } from '@tanstack/react-router'
import { Suspense, useCallback, useState, useEffect, useRef } from 'react'
import { DialogProvider } from '@renderer/context/dialog-context'
import { ModelAvailabilityActionProvider } from '@renderer/context/model-availability-action-context'
import { UpdateStatusProvider } from '@renderer/context/update-status-context'
import { UpdateToastNotifier } from '@renderer/components/update-toast-notifier'
import { AvatarAddonsProvider } from '@renderer/components/agents/agent-avatar/avatar-addons'
import { AppSidebar } from '@renderer/components/layout/app-sidebar'
import { WindowControls } from '@renderer/components/layout/window-controls'
import { ContainerSetupHandler } from '@renderer/components/settings/container-setup-handler'
import { SidebarProvider, SidebarInset } from '@renderer/components/ui/sidebar'
import { CmdHintProvider } from '@renderer/context/cmd-hint-context'
import { MenuCommandHandler } from '@renderer/components/menu-command-handler'
import { PackageImportHandler } from '@renderer/components/package-import-handler'
import { HistoryNavigationHandler } from '@renderer/components/history-navigation-handler'
import { PresenceHeartbeat } from '@renderer/hooks/use-presence'
import { PresenceDetailsProvider } from '@renderer/hooks/use-presence-details'
import { GlobalNotificationHandler } from '@renderer/components/notifications/global-notification-handler'
import { AgentStatusPush } from '@renderer/components/notifications/agent-status-push'
import { SignupHandoffConsumer } from '@renderer/components/signup-handoff-consumer'
import { OnboardingProvider } from '@renderer/context/onboarding-context'
import { useSearchOpen } from '@renderer/context/search-context'
import { useUserSettings } from '@renderer/hooks/use-user-settings'
import { useTheme } from '@renderer/hooks/use-theme'
import { useInsetRadius } from '@renderer/hooks/use-inset-radius'
import { useKeyboardViewport } from '@renderer/hooks/use-keyboard-viewport'
import { useUser } from '@renderer/context/user-context'
import { useAnalyticsTracking } from '@renderer/context/analytics-context'
import { useSettings } from '@renderer/hooks/use-settings'
import { DocumentTitle } from '@renderer/hooks/use-document-title'
import { setRendererErrorReportingEnabled, setRendererErrorReportingUser } from '@renderer/lib/error-reporting'
import { homeSearchSchema } from '@renderer/router/search-schemas'
import { lenient } from '@renderer/router/zod-search'
import { AuthRouteBoundary } from '@renderer/router/auth-boundary'

const SearchDialog = lazyRouteComponent(
  () => import('@renderer/components/search/search-dialog'),
  'SearchDialog',
)
const GettingStartedWizard = lazyRouteComponent(
  () => import('@renderer/components/wizard/getting-started-wizard'),
  'GettingStartedWizard',
)

/**
 * Where the search dialog mounts. A leaf, so that opening and closing search
 * renders this and the dialog, not the root layout and everything it wraps.
 * The dialog stays off the boot graph until first opened, then stays mounted
 * (closed) so Radix can play its exit animation and restore focus.
 */
function SearchDialogMount() {
  const open = useSearchOpen()
  const [everOpened, setEverOpened] = useState(false)

  useEffect(() => {
    if (open) setEverOpened(true)
  }, [open])

  if (!open && !everOpened) return null
  return (
    <Suspense fallback={null}>
      <SearchDialog />
    </Suspense>
  )
}

/**
 * Root route: the always-mounted chrome (window controls, update toaster), the
 * app-level providers, and the wizard gate. Renders `<Outlet/>` for the app
 * shell.
 */
export function RootLayout() {
  return <AuthRouteBoundary><RootLayoutContent /></AuthRouteBoundary>
}

function RootLayoutContent() {
  useTheme()
  useInsetRadius()
  useKeyboardViewport()

  const [wizardOpen, setWizardOpen] = useState(false)
  const [wizardAgentOnly, setWizardAgentOnly] = useState(false)
  const { data: userSettings } = useUserSettings()
  const { data: globalSettings } = useSettings()
  const { isAuthMode, isAdmin, user } = useUser()
  const { identify } = useAnalyticsTracking()
  const search = useRouterState({
    select: (s) => s.location.search as Record<string, unknown>,
  })
  // The MCP consent page stands alone: a person signing in there for the first
  // time is connecting a client, not setting up, so the wizard waits, and the
  // signup handoff does not read the OAuth query's `prompt` as its own.
  const standalone = useRouterState({ select: (s) => /^\/oauth\/consent\/?$/i.test(s.location.pathname) })
  const { prompt, template_slug } = lenient(homeSearchSchema)(search)
  const hasAutoOpened = useRef(false)
  // Latched from the URL on first sighting so stripping the params cannot
  // reopen the create screen mid-install.
  const templateHandoffArmed = useRef(false)
  if (template_slug && !prompt) templateHandoffArmed.current = true

  useEffect(() => {
    identify()
  }, [identify])

  // Warm the search chunk once boot settles so the first cmd/ctrl-K opens
  // instantly instead of waiting on a network fetch. Off the critical path by
  // construction: idle callback (or a timer where unsupported, e.g. Safari).
  useEffect(() => {
    if (typeof window.requestIdleCallback === 'function') {
      const id = window.requestIdleCallback(() => {
        void SearchDialog.preload?.()
      })
      return () => window.cancelIdleCallback(id)
    }
    const id = window.setTimeout(() => {
      void SearchDialog.preload?.()
    }, 2500)
    return () => window.clearTimeout(id)
  }, [])

  // Load the wizard chunk BEFORE flipping wizardOpen: the wizard replaces
  // <Outlet/> outright, so suspending after the flip would blank the whole
  // window for the duration of the fetch (worst on first-boot onboarding over
  // slow networks). preload() resolves even on failure — the render then hits
  // lazyRouteComponent's reload-once / error path instead of never opening.
  const openWizard = useCallback(() => {
    void (GettingStartedWizard.preload?.() ?? Promise.resolve()).then(() => setWizardOpen(true))
  }, [])

  const shareErrorReports = globalSettings?.shareErrorReports
  useEffect(() => {
    if (shareErrorReports !== undefined) {
      setRendererErrorReportingEnabled(shareErrorReports !== false)
    }
  }, [shareErrorReports])

  useEffect(() => {
    if (user) {
      setRendererErrorReportingUser({ id: user.id, email: user.email })
    } else {
      setRendererErrorReportingUser(null)
    }
  }, [user])

  useEffect(() => {
    if (hasAutoOpened.current || standalone) return
    if (!userSettings || !globalSettings) return

    if (userSettings.setupCompleted) return

    if (!isAuthMode) {
      hasAutoOpened.current = true
      setWizardAgentOnly(false)
      openWizard()
    } else if (!globalSettings.setupCompleted && isAdmin) {
      hasAutoOpened.current = true
      setWizardAgentOnly(false)
      openWizard()
    } else if (globalSettings.setupCompleted) {
      hasAutoOpened.current = true
      if (templateHandoffArmed.current) return
      setWizardAgentOnly(true)
      openWizard()
    }
  }, [userSettings, globalSettings, isAuthMode, isAdmin, openWizard, standalone])

  return (
    <DialogProvider onOpenWizard={openWizard}>
      <ModelAvailabilityActionProvider>
        <UpdateStatusProvider>
          <OnboardingProvider>
            {/* Around both the heartbeat and the pages: a page adds details to its tab's report (docs/presence.md). */}
            <PresenceDetailsProvider>
              {/* Real-time + native-nav handlers live HERE (root, above the
                  shell⇄settings switch) so they stay mounted while /settings is open.
                  The /settings route replaces the whole shell, so handlers mounted
                  inside the shell would unmount on open — dropping the notification
                  SSE + OS popups, the container-setup stream, and any native
                  menu/tray command fired while in settings. MenuCommandHandler also
                  drains the window-closed menu-command queue (SUP-264). All only need
                  useNavigate / useDialogs / useUser / useUserSettings — available at
                  the root route. */}
              {/* A leaf, not a hook call up top: the title follows the current
                  agent, session and streaming flag, which change several times a
                  chat turn and would re-render this whole layout each time. */}
              <DocumentTitle />
              <MenuCommandHandler />
              <PackageImportHandler />
              <HistoryNavigationHandler />
              <GlobalNotificationHandler />
              {/* Tells the server where in the app this tab is (docs/presence.md). */}
              <PresenceHeartbeat />
              <AgentStatusPush />
              <ContainerSetupHandler />
              <WindowControls />
              <UpdateToastNotifier />
              <AvatarAddonsProvider enabled={userSettings?.avatarAddonsEnabled}>
                {/* Rendered here (inside the router) so it can use useNavigate. */}
                <SearchDialogMount />
                {/* Above the wizard ternary: the wizard replaces the outlet, so a
                    consumer inside the outlet may never commit an effect. */}
                {/* Not on the consent page: an OAuth request carries `prompt=consent`,
                    which is not the signup handoff's `?prompt=` and must not be read as one. */}
                {!standalone && <SignupHandoffConsumer />}
                {wizardOpen && !standalone ? (
                  <Suspense fallback={null}>
                    <GettingStartedWizard agentOnly={wizardAgentOnly} onClose={() => setWizardOpen(false)} />
                  </Suspense>
                ) : (
                  <Outlet />
                )}
              </AvatarAddonsProvider>
            </PresenceDetailsProvider>
          </OnboardingProvider>
        </UpdateStatusProvider>
      </ModelAvailabilityActionProvider>
    </DialogProvider>
  )
}

/**
 * App shell (pathless layout, mount-survival anchor #1): the sidebar + inset
 * that stays mounted as the `<Outlet/>` swaps between home, notifications, and an
 * agent. Settings is a top-level route, a sibling of this shell, so it replaces
 * the whole shell via the router rather than a boolean here.
 */
export function AppShellLayout() {
  return (
    <CmdHintProvider>
      <SidebarProvider className="h-screen">
        <AppSidebar />
        <SidebarInset className="min-w-0">
          <Outlet />
        </SidebarInset>
      </SidebarProvider>
    </CmdHintProvider>
  )
}
