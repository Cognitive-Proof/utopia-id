export const metadata = { title: 'Example App' }

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body style={{ font: '16px/1.5 system-ui', maxWidth: 560, margin: '4rem auto', padding: '0 1rem' }}>{children}</body>
    </html>
  )
}
