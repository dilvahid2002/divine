export interface RememberedUser {
  name: string
  username: string
  password: string
  roles: string[]
}

const STORAGE_KEY = 'work-manager-remembered-user'

/*
 * Normal users' passwords are deliberately NOT saved in the
 * browser. Only what the app needs to keep the user signed in
 * is stored.
 *
 * The one exception is the built-in admin account: App.tsx
 * checks password === 'admin' to show UserManager, so that
 * fixed value is kept for the admin only.
 */
export const saveRememberedUser = (user: RememberedUser) => {
  try {
    const isBuiltInAdmin =
      user.username === 'admin' && user.password === 'admin'

    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        name: user.name,
        username: user.username,
        roles: user.roles,
        ...(isBuiltInAdmin ? { password: 'admin' } : {}),
      }),
    )
  } catch (error) {
    console.error('Could not save login:', error)
  }
}

export const loadRememberedUser = (): RememberedUser | null => {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)

    if (!raw) return null

    const data = JSON.parse(raw)

    if (!data?.username || !data?.name) return null

    return {
      name: data.name,
      username: data.username,
      password:
        typeof data.password === 'string' ? data.password : '',
      roles: Array.isArray(data.roles) ? data.roles : [],
    }
  } catch {
    return null
  }
}

export const clearRememberedUser = () => {
  try {
    localStorage.removeItem(STORAGE_KEY)
  } catch (error) {
    console.error('Could not clear login:', error)
  }
}