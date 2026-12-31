window.__ModuleLoader__.load({
  id: '@local/dsh-agent-room',
  factory(require) {
    const react = require('react')
    const module = { exports: {} }
    const exports = module.exports

    const PANEL_ID = 'dsh-agent-room'
    const BOARD_URL = 'http://127.0.0.1:18866/board'

    function selectedSessionId(sessions) {
      const byId = sessions && sessions.byId
      if (!byId || typeof byId !== 'object') return ''
      let session = Object.values(byId).find((row) => row && (row.retainedBy?.mainView ?? 0) > 0)
      const seen = new Set()
      while (session && (session.origin === 'subagent' || session.origin === 'side') && session.parentId !== undefined && !seen.has(session.id)) {
        seen.add(session.id)
        const parent = byId[session.parentId]
        if (!parent) break
        session = parent
      }
      return typeof session?.id === 'string' ? session.id.trim() : ''
    }

    function AgentRoomPanelIcon(props) {
      const size = typeof props === 'number' ? props : (props && props.size) || 18
      return react.createElement(
        'svg',
        {
          'data-dsh-panel-entry': PANEL_ID,
          viewBox: '0 0 16 16',
          width: size,
          height: size,
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: '1.3',
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': 'true',
        },
        react.createElement('path', { d: 'M2 3.2h8.2v4.9H5.8L3.4 10V8.1H2z' }),
        react.createElement('path', { d: 'M6 9.8h4.3L13.5 12V6.4h-2' }),
        react.createElement('circle', { cx: '4.4', cy: '5.65', r: '0.35', fill: 'currentColor', stroke: 'none' }),
        react.createElement('circle', { cx: '6.1', cy: '5.65', r: '0.35', fill: 'currentColor', stroke: 'none' }),
        react.createElement('circle', { cx: '7.8', cy: '5.65', r: '0.35', fill: 'currentColor', stroke: 'none' })
      )
    }

    function AgentRoomPanel(props) {
      let sessionId = ''
      try {
        if (typeof props?.useSessions === 'function') {
          sessionId = props.useSessions(selectedSessionId) || ''
        }
      } catch {}
      return react.createElement(
        'div',
        {
          'data-dsh-agent-room': '',
          style: {
            width: '100%',
            height: '100%',
            minHeight: 0,
            display: 'flex',
            flexDirection: 'column',
            background: '#F2F2F2',
          },
        },
        react.createElement('iframe', {
          src: sessionId ? BOARD_URL + '?sessionId=' + encodeURIComponent(sessionId) : BOARD_URL,
          title: 'Agent Room',
          allow: 'clipboard-read; clipboard-write',
          style: { flex: 1, width: '100%', height: '100%', border: 0, display: 'block', background: '#F2F2F2' },
        })
      )
    }

    const inject = ['slots']

    function apply(ctx) {
      ctx.effect(() => {
        const disposeSidebar = ctx.slots.inject('sidebar.panellist', () =>
          ctx.slots.register(
            {
              name: 'sidebar.panellist',
              id: PANEL_ID,
              order: 25,
              label: () => 'Agent Room',
            },
            AgentRoomPanelIcon
          )
        )
        const disposeMain = ctx.slots.inject('main', () =>
          ctx.slots.register({ name: 'main', key: PANEL_ID }, AgentRoomPanel)
        )
        return () => {
          try { disposeSidebar?.() } catch {}
          try { disposeMain?.() } catch {}
        }
      }, 'agent-room: sidebar entry and main panel')
    }

    exports.name = 'ui-agent-room'
    exports.inject = inject
    exports.apply = apply
    return module.exports
  },
})
