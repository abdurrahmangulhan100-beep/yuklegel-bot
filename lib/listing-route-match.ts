/**
 * Güzergâh filtresi için yön güvenliği.
 * Şehir adlarının ilanın herhangi bir yerinde geçmesi, o şehrin çıkış/varış
 * olduğunu kanıtlamaz. Bu nedenle yönü çözümlenemeyen ilanlar seçilmiş
 * Nereden/Nereye filtresine dahil edilmez.
 */
export type RouteMatchInput = {
  fromCity?: string
  toCity?: string
  destinations?: string[]
}

export function matchesSelectedRoute(load: RouteMatchInput, from: string, to: string): boolean {
  if (from && load.fromCity !== from) return false
  if (to) {
    const targets = [load.toCity, ...(load.destinations ?? [])].filter(Boolean)
    if (!targets.includes(to)) return false
  }
  return true
}
