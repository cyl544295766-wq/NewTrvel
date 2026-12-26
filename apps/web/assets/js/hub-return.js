(() => {
  const user = document.querySelector('.topbar .tb-user')
  if (!user || user.querySelector('.hub-return')) return
  const portal = new URL('/', location.href)
  portal.port = ['localhost', '127.0.0.1', '[::1]'].includes(portal.hostname) ? '5173' : ''
  const link = document.createElement('a')
  link.className = 'hub-return'
  link.href = portal.href
  link.referrerPolicy = 'no-referrer'
  link.title = '返回门户'
  link.setAttribute('aria-label', link.title)
  link.innerHTML = '<svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 12H4m7-7-7 7 7 7"/></svg><span>返回门户</span>'
  user.prepend(link)
})()
