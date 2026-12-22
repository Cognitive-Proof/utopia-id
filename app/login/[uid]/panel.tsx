'use client'

import { useCallback, useEffect, useRef, useState } from 'react'

type View = {
  app: string
  gets: string[]
  numberStaysHere: boolean
  state: 'starting' | 'waiting' | 'connected' | 'checking' | 'verified' | 'completed' | 'declined' | 'refused' | 'expired'
  attempt: number
  reason?: string
  matchingCode?: string
  invitationUrl?: string
  qr?: string
}

const STATUS: Record<View['state'], string> = {
  starting: 'Preparing your sign-in…',
  waiting: 'Waiting for your wallet',
  connected: 'Wallet connected. Answer the request there.',
  checking: 'Checking your card…',
  verified: 'Signed in',
  completed: 'Signed in',
  declined: 'You declined in your wallet. Nothing was shared.',
  refused: 'This card was refused',
  expired: 'This request ran out of time',
}

const OVER = ['declined', 'refused', 'expired']

export function LoginPanel({ uid }: { uid: string }) {
  const [view, setView] = useState<View>()
  const [problem, setProblem] = useState<'not_this_browser' | 'offline'>()
  const [copied, setCopied] = useState(false)
  const leaving = useRef(false)

  const call = useCallback(
    async (step: 'state' | 'again' | 'complete' | 'cancel') => {
      const response = await fetch(`/login/${uid}/${step}`, { method: step === 'state' ? 'GET' : 'POST', cache: 'no-store' })
      if (response.status === 403) {
        setProblem('not_this_browser')
        return undefined
      }
      if (!response.ok) throw new Error(String(response.status))
      setProblem(undefined)
      return response.json()
    },
    [uid],
  )

  const leave = useCallback(
    async (step: 'complete' | 'cancel') => {
      if (leaving.current) return
      leaving.current = true
      try {
        const next = await call(step)
        if (next?.location) window.location.assign(next.location)
        else leaving.current = false
      } catch {
        leaving.current = false
      }
    },
    [call],
  )

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>
    let stopped = false
    const poll = async () => {
      let again = true
      try {
        const next: View | undefined = await call('state')
        if (stopped) return
        if (!next) again = false
        else {
          setView(next)
          if (next.state === 'verified' || next.state === 'completed') await leave('complete')
        }
      } catch {
        if (!stopped) setProblem('offline')
      }
      if (again && !stopped) timer = setTimeout(poll, 1500)
    }
    void poll()
    return () => {
      stopped = true
      clearTimeout(timer)
    }
  }, [call, leave])

  if (problem === 'not_this_browser') {
    return (
      <section className="card">
        <h1>This sign-in belongs to another browser</h1>
        <p>
          A sign-in can only be finished in the browser that started it, or it has already ended. Go back to the app you
          want to use and start again.
        </p>
      </section>
    )
  }
  if (!view) {
    return (
      <section className="card">
        <p role="status">{problem === 'offline' ? 'No connection to Utopia ID. Trying again…' : 'Loading…'}</p>
      </section>
    )
  }

  const open = view.state === 'waiting' || view.state === 'connected'
  return (
    <section className="card">
      <h1>
        Sign in to <strong>{view.app}</strong>
      </h1>

      <p className={`status ${view.state}`} role="status" data-state={view.state}>
        {STATUS[view.state]}
      </p>
      {problem === 'offline' && <p>No connection to Utopia ID. Trying again…</p>}
      {view.state === 'refused' && <p className="reason">{view.reason}</p>}

      {open && (
        <>
          <div className="ask">
            <img src={view.qr} alt="QR code to open in your wallet" width={280} height={280} />
            <div>
              <p>Scan this with your wallet, or open it on this device:</p>
              <p className="actions">
                <a className="button" href={view.invitationUrl}>
                  Open in wallet
                </a>
                <button
                  type="button"
                  className="quiet"
                  onClick={async () => {
                    await navigator.clipboard.writeText(view.invitationUrl!)
                    setCopied(true)
                    setTimeout(() => setCopied(false), 2000)
                  }}
                >
                  {copied ? 'Copied' : 'Copy link'}
                </button>
              </p>
              <p className="code-label">Your wallet must show this code:</p>
              <p className="code" data-testid="matching-code">
                {view.matchingCode}
              </p>
              <p className="small">
                If it shows another code, or you didn&apos;t start this sign-in yourself, decline: somebody may be trying to
                sign in as you.
              </p>
            </div>
          </div>
        </>
      )}

      {OVER.includes(view.state) && (
        <p>
          <button
            type="button"
            className="button"
            onClick={() =>
              call('again')
                .then((next) => next && setView(next))
                .catch(() => setProblem('offline'))
            }
          >
            Try again
          </button>
        </p>
      )}

      <h2>{view.app} will get</h2>
      <ul data-testid="gets">
        {view.gets.map((field) => (
          <li key={field}>{field}</li>
        ))}
      </ul>
      {view.numberStaysHere && (
        <p className="small">Your wallet also shows Utopia ID your citizen number, to know it is you. {view.app} doesn&apos;t get it.</p>
      )}

      {view.state !== 'verified' && view.state !== 'completed' && (
        <p>
          <button type="button" className="link" onClick={() => void leave('cancel')}>
            Cancel and go back to {view.app}
          </button>
        </p>
      )}
    </section>
  )
}
