import type { Metadata } from 'next'

import './globals.css'

export const metadata: Metadata = {
  title: 'Utopia ID',
  description: 'Sign in with your Citizen Card.',
}

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>
        <header className="header">
          <span className="mark" aria-hidden="true">
            U
          </span>
          Utopia ID
        </header>
        <main>{children}</main>
        <footer>Utopia is a fictional country, used to test digital credentials.</footer>
      </body>
    </html>
  )
}
