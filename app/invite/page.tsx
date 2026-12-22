// Where an invitation link lands when it is opened in a browser instead of a wallet
export default function InvitePage() {
  return (
    <section className="card">
      <h1>This is a sign-in request for your wallet</h1>
      <p>
        Copy this page&apos;s address and paste it into the wallet that holds your Citizen Card, under{' '}
        <strong>Accept invitation</strong>. Then go back to the page where you started signing in.
      </p>
      <p>Only do this for a sign-in you started yourself. Your wallet shows a code: it must match that page.</p>
    </section>
  )
}
