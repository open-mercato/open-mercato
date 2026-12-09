export function LoginBrandPanel() {
  return (
    <div className="dark absolute inset-0 overflow-hidden bg-card" aria-hidden="true" data-testid="login-brand-panel">
      <div className="animate-brand-drift-a absolute -bottom-1/4 -left-1/4 h-3/5 w-3/4 rounded-full bg-brand-lime blur-3xl" />
      <div className="animate-brand-drift-b absolute -right-1/3 -bottom-1/4 h-full w-3/4 rotate-12 rounded-full bg-brand-violet blur-3xl" />
      <div className="animate-brand-drift-a absolute -bottom-1/3 left-1/4 h-1/2 w-3/5 -rotate-12 rounded-full bg-brand-yellow blur-3xl" />
      <div className="animate-brand-drift-b absolute -left-1/3 top-1/4 h-2/5 w-full -rotate-12 rounded-full bg-card blur-3xl" />
      <div className="animate-brand-drift-a absolute -right-1/4 bottom-1/4 h-1/4 w-1/2 rotate-45 rounded-full bg-brand-lime opacity-70 blur-3xl" />
    </div>
  )
}
