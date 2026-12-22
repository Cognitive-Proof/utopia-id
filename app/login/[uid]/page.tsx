import { LoginPanel } from './panel'

export const dynamic = 'force-dynamic'

export default async function LoginPage({ params }: { params: Promise<{ uid: string }> }) {
  const { uid } = await params
  return <LoginPanel uid={uid} />
}
