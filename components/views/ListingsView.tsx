"use client"

import { useEffect, useMemo, useRef, useState } from "react"
import { Load, LoadCard } from "@/components/LoadCard"
import { estimateKm, approxKm } from "@/lib/distance"
import { VehicleIcon, type VehicleKind } from "@/components/VehicleIcon"
import { PackageSearch, Plus, X, MapPin, Crown, ArrowUpDown, Search, ArrowUp, ChevronRight, Check } from "lucide-react"
import { Sheet } from "@/components/Sheet"
import { extractPhone, normalizeStoredPhone } from "@/lib/phone"
import { foldSearch, searchTokens, dropImpliedProvince } from "@/lib/search"
import { usePremium } from "@/components/PremiumProvider"
import { FREE_DELAY_MINUTES, openPremium } from "@/lib/premium"
import { cn } from "@/lib/utils"
import { CITY_NAMES, analyzeListing, fold } from "@/lib/route"
import { supabase } from "@/lib/supabase"
import { SourceInfoButton } from "@/components/SourceInfo"

type ListingsViewProps = {
  loads: Load[]
  stats: {
    activeTotal?: number
    todayUserCount?: number
    pendingTrips: number
    activeRoutesCount: number
    botCount?: number
    last24h?: number
  }
  loading: boolean
  dataError?: string | null
  onRetry?: () => void
  activeFilter: string
  setActiveFilter: (filter: string) => void
  sourceFilter: "all" | "user" | "bot"
  setSourceFilter: (source: "all" | "user" | "bot") => void
  setIsCreateOpen: (open: boolean) => void
  searchQuery?: string
  favoriteIds?: string[]
  onToggleFavorite?: (id?: string) => void
  onUserBlocked?: (key: string) => void
  onCitySearch?: (city: string) => void
  hasMore?: boolean
  onLoadMore?: () => void
  /** Ücretsiz kullanıcı için: son gecikme penceresinde gelen ama henüz gösterilmeyen ilan sayısı */
  lockedCount?: number
  /** Nereden / Nereye: sunucuda TÜM ilanlar arasında filtrelenir (page.tsx) */
  from?: string
  to?: string
  onRouteChange?: (from: string, to: string) => void
}

const FILTER_ICON: Record<string, VehicleKind> = { "Tümü": "tumu", "Kapalı Dorse": "tir", Kamyon: "kamyon", Kamyonet: "kamyon", Frigo: "frigo", "Kırkayak": "kirkayak", "13.60 Açık Dorse": "acikdorse", Damperli: "damperli" }
const FILTER_OPTIONS = ["Tümü", "Kapalı Dorse", "Kamyon", "Kamyonet", "Frigo", "Kırkayak", "13.60 Açık Dorse", "Damperli"]

const byTr = (a: string, b: string) => a.localeCompare(b, "tr-TR")

// ---- Güzergâh sayıları: seçilen şehir için TÜM ilanlarda "nereye/nereden kaç ilan var" ----
type CityStat = { total: number; map: Map<string, number>; failed?: boolean }
const STAT_TTL = 2 * 60_000
const statCache = new Map<string, { at: number; stat: CityStat }>()
const cityVariants = (t: string) => {
  const ascii = t.replace(/ı/g, "i").replace(/İ/g, "I").replace(/ş/g, "s").replace(/Ş/g, "S").replace(/ğ/g, "g").replace(/Ğ/g, "G").replace(/ü/g, "u").replace(/Ü/g, "U").replace(/ö/g, "o").replace(/Ö/g, "O").replace(/ç/g, "c").replace(/Ç/g, "C")
  return Array.from(new Set([t, ascii, t.toLocaleLowerCase("tr-TR"), t.toLocaleUpperCase("tr-TR"), ascii.toLowerCase(), ascii.toUpperCase()]))
}

/** mode "dest": city çıkışlı ilanların varış şehirleri; mode "orig": city varışlı ilanların çıkış şehirleri. Veri tasarrufu için yalnızca gerekli sütunlar çekilir. */
async function loadStat(city: string, mode: "dest" | "orig", premium: boolean): Promise<CityStat> {
  const key = `${mode}|${city}|${premium ? 1 : 0}`
  const hit = statCache.get(key)
  if (hit && Date.now() - hit.at < STAT_TTL) return hit.stat
  if (!supabase) return { total: 0, map: new Map(), failed: true }
  try {
    const or = (fields: string[]) => fields.flatMap((f) => cityVariants(city).map((v) => `${f}.ilike.%${v}%`)).join(",")
    const cutoff = new Date(Date.now() - 14 * 86400000).toISOString()
    const makeBotQuery = () => {
      let query = supabase.from("bot_listings").select("from_city,to_city,cargo_detail,phone").gte("created_at", cutoff).or(or(["from_city", "to_city", "cargo_detail"]))
      if (!premium) query = query.lte("created_at", new Date(Date.now() - FREE_DELAY_MINUTES * 60000).toISOString())
      return query
    }
    const makeUserQuery = () => supabase.from("listings").select("from_city,to_city,cargo_detail,message").or(or(["from_city", "to_city", "cargo_detail", "message"]))
    // Şehir sayıları 400 satırla sınırlandırılmaz. İki kaynak da tamamen okunmadan
    // kesin sayı üretmeyiz; aksi halde varış/çıkış şehirleri eksik veya yanıltıcı olur.
    const PAGE = 500
    const readAll = async (makeQuery: () => any) => {
      const result: any[] = []
      for (let offset = 0; ; offset += PAGE) {
        const page = await makeQuery().order("created_at", { ascending: false }).range(offset, offset + PAGE - 1)
        if (page.error) throw page.error
        const batch = (page.data as any[]) ?? []
        result.push(...batch)
        if (batch.length < PAGE) break
      }
      return result
    }
    const [botRows, userRows] = await Promise.all([readAll(makeBotQuery), readAll(makeUserQuery)])
    const rows: { r: any; user: boolean }[] = [
      ...userRows.map((r) => ({ r, user: true })),
      ...botRows.map((r) => ({ r, user: false })),
    ]
    const map = new Map<string, number>()
    let total = 0
    const seenBot = new Set<string>()
    for (const { r, user } of rows) {
      // Liste ile AYNI kurallar: telefonsuz saha ilanı listeye girmez, aynı ilan tekrar paylaşıldıysa tek sayılır
      let dupKey = ""
      if (!user) {
        const ph = extractPhone(r.cargo_detail) || normalizeStoredPhone(r.phone)
        if (!ph) continue
        dupKey = ph.replace(/\D/g, "") + "|" + (r.from_city ?? "") + ">" + (r.to_city ?? "") + "|" + fold(r.cargo_detail ?? "").replace(/[^a-z0-9]/g, "").slice(0, 120)
        if (seenBot.has(dupKey)) continue
      }
      const a: any = analyzeListing({ from: r.from_city, to: r.to_city, cargo: r.cargo_detail, message: user ? r.message : undefined, trustFields: user })
      const fromCity: string | undefined = a.from?.city
      const toCity: string | undefined = a.to?.city
      const cities: string[] = a.cities ?? []
      const dests: string[] = a.destinations ?? []
      const origins = Array.from(new Set([fromCity, ...(fromCity ? [] : cities)].filter(Boolean) as string[]))
      const targets = Array.from(new Set([toCity, ...dests, ...(toCity ? [] : cities)].filter(Boolean) as string[]))
      const ok = mode === "dest" ? origins.includes(city) : targets.includes(city)
      if (!ok) continue
      if (dupKey) seenBot.add(dupKey)
      total++
      for (const c of mode === "dest" ? targets : origins) {
        if (c === city) continue
        map.set(c, (map.get(c) ?? 0) + 1)
      }
    }
    const stat = { total, map }
    statCache.set(key, { at: Date.now(), stat })
    return stat
  } catch {
    return { total: 0, map: new Map(), failed: true }
  }
}

export function ListingsView({
  loads,
  stats,
  loading,
  dataError = null,
  onRetry,
  activeFilter,
  setActiveFilter,
  sourceFilter,
  setSourceFilter,
  setIsCreateOpen,
  searchQuery = "",
  favoriteIds = [],
  onToggleFavorite,
  onUserBlocked,
  onCitySearch,
  hasMore = false,
  onLoadMore,
  lockedCount = 0,
  from = "",
  to = "",
  onRouteChange
}: ListingsViewProps) {
  const fmt = (n: number) => n.toLocaleString("tr-TR")
  const { isPremium, loading: premiumLoading } = usePremium()
  const [showBackToTop, setShowBackToTop] = useState(false)
  const topMarkerRef = useRef<HTMLDivElement | null>(null)

  // Mobil webview/TWA ve tarayıcılarda kaydırma window yerine bir kapsayıcıda
  // gerçekleşebilir. Capture aşamasındaki document dinleyicisi tüm scroll
  // alanlarını yakalar; üst işaretçinin ekrandaki konumu gerçek kaydırmayı ölçer.
  useEffect(() => {
    let frame = 0
    const update = () => {
      if (frame) return
      frame = window.requestAnimationFrame(() => {
        frame = 0
        const markerTop = topMarkerRef.current?.getBoundingClientRect().top
        const scrolled = typeof markerTop === "number"
          ? markerTop < -480
          : (window.scrollY || document.documentElement.scrollTop || document.body.scrollTop) > 480
        setShowBackToTop((current) => current === scrolled ? current : scrolled)
      })
    }

    update()
    document.addEventListener("scroll", update, { passive: true, capture: true })
    window.addEventListener("scroll", update, { passive: true })
    window.addEventListener("resize", update, { passive: true })
    return () => {
      document.removeEventListener("scroll", update, true)
      window.removeEventListener("scroll", update)
      window.removeEventListener("resize", update)
      if (frame) window.cancelAnimationFrame(frame)
    }
  }, [])

  // scrollIntoView, sayfanın veya iç kaydırma alanının doğru olanını kaydırır.
  const backToTop = () => {
    const marker = topMarkerRef.current
    if (marker) {
      marker.scrollIntoView({ behavior: "smooth", block: "start" })
      return
    }
    window.scrollTo({ top: 0, behavior: "smooth" })
  }

  const setRoute = (f: string, t: string) => onRouteChange?.(f, t)
  const setFrom = (f: string) => setRoute(f, to)
  const setTo = (t: string) => setRoute(from, t)

  // Filtreler kendiliğinden temizlenir: sekmeden çıkınca ve yeni bir arama yapılınca sıfırlanır
  const resetRef = useRef({ setActiveFilter, setSourceFilter, onRouteChange })
  resetRef.current = { setActiveFilter, setSourceFilter, onRouteChange }
  useEffect(() => {
    try { localStorage.removeItem("listing_filters_v3") } catch {}
    return () => {
      const r = resetRef.current
      r.setActiveFilter("Tümü"); r.setSourceFilter("all"); r.onRouteChange?.("", "")
    }
  }, [])
  const lastQueryRef = useRef(searchQuery)
  useEffect(() => {
    if (lastQueryRef.current === searchQuery) return
    lastQueryRef.current = searchQuery
    if (!searchQuery.trim()) return
    const r = resetRef.current
    r.setActiveFilter("Tümü"); r.setSourceFilter("all"); r.onRouteChange?.("", "")
  }, [searchQuery])

  const matchFrom = (l: Load, c: string) => (l.fromCity ? l.fromCity === c : (l.cities ?? []).includes(c))
  const matchTo = (l: Load, c: string) => (l.toCity ? l.toCity === c || (l.destinations ?? []).includes(c) : (l.cities ?? []).includes(c))

  // Seçilen şehre göre diğer listedeki şehirlerin ilan sayıları (tüm ilanlar)
  const [destStat, setDestStat] = useState<CityStat | null>(null) // from seçiliyken: varışlar
  const [origStat, setOrigStat] = useState<CityStat | null>(null) // to seçiliyken: çıkışlar
  useEffect(() => {
    setDestStat(null)
    if (!from) return
    let dead = false
    loadStat(from, "dest", isPremium).then((st) => { if (!dead) setDestStat(st) })
    return () => { dead = true }
  }, [from, isPremium])
  useEffect(() => {
    setOrigStat(null)
    if (!to) return
    let dead = false
    loadStat(to, "orig", isPremium).then((st) => { if (!dead) setOrigStat(st) })
    return () => { dead = true }
  }, [to, isPremium])

  // Şehir seçici (alttan açılan pencere): hangi kutu açık?
  const [picker, setPicker] = useState<null | "from" | "to">(null)

  const [sort, setSort] = useState<"new" | "near" | "far">("new")
  const visibleLoads = useMemo(() => {
    const tokens = dropImpliedProvince(searchTokens(searchQuery))
    const wordRes = tokens.map((t) => new RegExp("(^|[^a-z0-9])" + t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")))
    const matchSearch = (l: Load) => {
      if (!wordRes.length) return true
      const hay = foldSearch([l.from, l.to, l.cargo, l.message, l.company, l.vehicle, l.phone, l.fromCity, l.toCity, l.fromDistrict, l.toDistrict, ...(l.cities ?? []), ...(l.extraCities ?? []), ...(l.destinations ?? [])].filter(Boolean).join(" "))
      return wordRes.every((re) => re.test(hay))
    }
    const list = loads.filter((l) => {
      if (!matchSearch(l)) return false
      if (from && !matchFrom(l, from)) return false
      if (to && !matchTo(l, to)) return false
      if (from && to && from !== to && l.fromCity && l.toCity && !(l.fromCity === from && matchTo(l, to))) return false
      return true
    })
    if (sort === "new") return list
    // Mesafe sırası: km'si bilinmeyen ilanlar (şehir çifti yok) sona gider
    const km = (l: Load) => estimateKm(l.fromCity, l.toCity) ?? approxKm(l.fromCity, l.toCity) ?? Infinity
    return [...list].sort((a, b) => (sort === "near" ? km(a) - km(b) : (km(b) === Infinity ? -1 : km(b)) - (km(a) === Infinity ? -1 : km(a))))
  }, [loads, from, to, sort, searchQuery])

  // Uzun listeyi tek seferde çizmek mobilde kasmaya yol açar: ekran kaydıkça parça parça ekle
  const CHUNK = 20
  const [shown, setShown] = useState(CHUNK)
  const sentinelRef = useRef<HTMLDivElement | null>(null)
  const filterKey = `${activeFilter}|${sourceFilter}|${from}|${to}|${searchQuery}`
  useEffect(() => { setShown(CHUNK) }, [filterKey])

  const renderedItems = useMemo(() => visibleLoads.slice(0, shown), [visibleLoads, shown])
  const hasHiddenLocal = shown < visibleLoads.length

  useEffect(() => {
    const el = sentinelRef.current
    if (!el || !hasHiddenLocal) return
    const io = new IntersectionObserver(
      (entries) => { if (entries[0].isIntersecting) setShown((n) => n + CHUNK) },
      { rootMargin: "600px 0px" }
    )
    io.observe(el)
    return () => io.disconnect()
  }, [hasHiddenLocal, shown])

  const favoriteSet = useMemo(() => new Set(favoriteIds), [favoriteIds])

  const hasExtraFilters = Boolean(from || to)
  const clearExtra = () => setRoute("", "")
  const clearAll = () => { setActiveFilter("Tümü"); setSourceFilter("all"); clearExtra() }
  const swapRoute = () => setRoute(to, from)

  const sources: { key: "all" | "user" | "bot"; label: string; count?: number; active: string }[] = [
    { key: "all", label: "Tümü", count: stats.activeTotal, active: "bg-primary text-primary-foreground shadow-sm" },
    { key: "user", label: "Nakliye Cepte", count: stats.todayUserCount, active: "bg-brand text-white shadow-sm" },
    { key: "bot", label: "Saha Ağı", count: stats.botCount, active: "bg-[#315d83] text-white shadow-sm" },
  ]

  return (
    <div className="mx-auto w-full max-w-[1480px] space-y-4 px-0 sm:space-y-5">
      <div ref={topMarkerRef} aria-hidden="true" className="h-px scroll-mt-3" />
      {/* Ücretsiz plan: tek satırlık, sakin Premium bilgisi */}
      {!premiumLoading && !isPremium && (
        <button
          type="button"
          onClick={openPremium}
          className="flex w-full items-center gap-2 rounded-2xl border border-amber-400/40 bg-amber-500/10 px-3 py-2 text-left text-xs font-semibold text-amber-700 active:scale-[0.99] dark:text-amber-300"
        >
          <Crown className="size-4 shrink-0" />
          <span className="min-w-0 flex-1">
            {lockedCount > 0
              ? `${lockedCount} yeni ilan Premium'da şu an açık, siz ${FREE_DELAY_MINUTES} dk sonra göreceksiniz`
              : `Ücretsiz planda yeni ilanlar ${FREE_DELAY_MINUTES} dk gecikmeli görünür`}
          </span>
          <span className="shrink-0 rounded-full bg-amber-500 px-2.5 py-1 text-[11px] font-bold text-white">Anında gör</span>
        </button>
      )}

      {/* Başlık */}
      <div className="flex items-center justify-between gap-3 rounded-2xl border border-border/70 bg-card/70 px-3 py-3 shadow-sm sm:px-5 sm:py-4">
        <div className="min-w-0">
          <h1 className="flex items-center gap-2 text-2xl font-extrabold tracking-tight text-foreground sm:text-3xl">
            İlanlar
            <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/10 px-2 py-0.5 text-[11px] font-bold text-emerald-600">
              <span aria-hidden className="size-1.5 animate-pulse rounded-full bg-emerald-500" />
              Canlı
            </span>
          </h1>
          <p className="mt-0.5 text-xs text-muted-foreground sm:text-sm">
            {typeof stats.last24h === "number" && stats.last24h > 0 && (
              <><b className="font-bold text-foreground">{fmt(stats.last24h)}</b> yeni ilan son 24 saatte · </>
            )}
            {typeof stats.activeTotal === "number" ? `${fmt(stats.activeTotal)} aktif ilan` : "İlan sayısı doğrulanıyor"} · güzergâhını seç, ara.
          </p>
          <SourceInfoButton className="mt-0.5 -ml-0.5 inline-flex min-h-9 items-center gap-1.5 rounded-full px-1 text-xs font-semibold text-foreground/80 active:opacity-70" />
        </div>
        <button
          type="button"
          aria-label="Yeni ilan oluştur"
          onClick={() => setIsCreateOpen(true)}
          className="inline-flex h-11 shrink-0 items-center justify-center gap-2 rounded-xl bg-brand px-3.5 text-sm font-bold text-white shadow-sm shadow-brand/15 transition-all hover:bg-brand/90 active:scale-[0.97] sm:h-12 sm:px-5"
        >
          <Plus className="size-4 sm:size-5" />
          <span className="hidden min-[390px]:inline">İlan Ver</span>
        </button>
      </div>

      {/* Kaynak sekmeleri */}
      <div className="grid grid-cols-3 gap-1.5 rounded-2xl border border-border/80 bg-card p-1.5 shadow-sm dark:shadow-none">
        {sources.map((s) => (
          <button
            key={s.key}
            onClick={() => setSourceFilter(s.key)}
            aria-pressed={sourceFilter === s.key}
            className={cn(
              "flex min-h-12 min-w-0 items-center justify-center gap-1.5 rounded-xl px-1.5 transition-all active:scale-[0.98] sm:min-h-13",
              sourceFilter === s.key ? s.active : "text-muted-foreground hover:bg-muted"
            )}
          >
            <span className="truncate text-[13px] font-semibold leading-tight">{s.label}</span>
            {typeof s.count === "number" && (
              <span className={cn("rounded-full px-1.5 text-[11px] font-bold tabular-nums", sourceFilter === s.key ? "bg-white/20 text-white" : "bg-muted text-muted-foreground")}>
                {fmt(s.count)}
              </span>
            )}
          </button>
        ))}
      </div>

      {/* Masaüstünde güzergâh + araç filtresi kaydırırken üstte sabit kalır (üst başlık 76 px) */}
      <div className="space-y-3.5 rounded-2xl border border-border/70 bg-card/45 p-2.5 sm:space-y-4 sm:p-4 lg:sticky lg:top-[76px] lg:z-20 lg:backdrop-blur-xl">
      {/* Güzergâh: iki büyük dokunma alanı, şehir seçimi alttan açılan pencerede */}
      <div className="relative rounded-xl border border-border/70 bg-card p-1.5 shadow-sm dark:shadow-none sm:p-2">
        <button type="button" onClick={() => setPicker("from")} className="flex min-h-14 w-full items-center gap-3 rounded-xl px-3 pr-14 text-left transition-colors hover:bg-muted/50 active:bg-muted/60 sm:min-h-[60px]">
          <span aria-hidden className="grid size-8 shrink-0 place-items-center rounded-full bg-emerald-500/15"><MapPin className="size-4 text-emerald-600" /></span>
          <span className="min-w-0 flex-1">
            <span className="block text-[10px] font-bold uppercase tracking-wider text-muted-foreground">Nereden</span>
            <span className={cn("block truncate text-[15px] leading-tight", from ? "font-extrabold text-foreground" : "font-medium text-muted-foreground")}>{from || "Tüm Türkiye"}</span>
          </span>
          <ChevronRight aria-hidden className="size-4 shrink-0 text-muted-foreground/60" />
        </button>
        <div aria-hidden className="mx-3 ml-[3.25rem] h-px bg-border" />
        <button type="button" onClick={() => setPicker("to")} className="flex min-h-14 w-full items-center gap-3 rounded-xl px-3 pr-14 text-left transition-colors hover:bg-muted/50 active:bg-muted/60 sm:min-h-[60px]">
          <span aria-hidden className="grid size-8 shrink-0 place-items-center rounded-full bg-brand/15"><MapPin className="size-4 text-brand" /></span>
          <span className="min-w-0 flex-1">
            <span className="block text-[10px] font-bold uppercase tracking-wider text-muted-foreground">Nereye</span>
            <span className={cn("block truncate text-[15px] leading-tight", to ? "font-extrabold text-foreground" : "font-medium text-muted-foreground")}>{to || "Tüm Türkiye"}</span>
          </span>
          <ChevronRight aria-hidden className="size-4 shrink-0 text-muted-foreground/60" />
        </button>
        <button
          type="button"
          onClick={swapRoute}
          disabled={!from && !to}
          aria-label="Çıkış ve varışı değiştir"
          className="absolute right-3 top-1/2 grid size-11 -translate-y-1/2 place-items-center rounded-full border border-border bg-card text-foreground/70 shadow-sm active:scale-90 disabled:opacity-40"
        >
          <ArrowUpDown className="size-4" />
        </button>
      </div>

      {/* Araç / tip çipleri (yatay kaydırma) */}
      <div className="-mx-4 sm:mx-0">
        <div className="no-scrollbar flex snap-x items-stretch gap-2 overflow-x-auto scroll-px-1 px-1 pb-1.5 sm:flex-wrap sm:px-0">
          {FILTER_OPTIONS.map((option) => {
            const active = activeFilter === option
            return (
              <button
                key={option}
                onClick={() => setActiveFilter(option)}
                aria-pressed={active}
                className={cn(
                  "flex h-10 shrink-0 snap-start flex-row items-center gap-1.5 rounded-xl border pl-2 pr-3.5 text-[13px] font-semibold transition-all active:scale-95 sm:h-11",
                  active ? "border-brand bg-brand text-white shadow-sm" : "border-border bg-card text-foreground/75 hover:border-input"
                )}
              >
                <span className="flex h-6 w-10 items-center justify-center">
                  <VehicleIcon kind={FILTER_ICON[option]} className="h-full w-full" />
                </span>
                <span className="whitespace-nowrap">{option}</span>
              </button>
            )
          })}
        </div>
      </div>

      </div>

      {!loading && searchQuery.trim().length > 0 && (
        <div className="flex min-w-0 items-center gap-2.5 rounded-2xl border border-brand/15 bg-gradient-to-r from-brand/[0.09] to-transparent px-3.5 py-3 text-xs text-foreground">
          <span className="grid size-8 shrink-0 place-items-center rounded-xl bg-brand/10 text-brand"><Search className="size-4" /></span>
          <span className="min-w-0 flex-1"><span className="block text-[10px] font-bold uppercase tracking-wider text-muted-foreground">Arama sonuçları</span><span className="block truncate text-[13px] font-extrabold">“{searchQuery}”</span></span>
          <span className="shrink-0 rounded-full bg-card px-2.5 py-1 text-[11px] font-extrabold tabular-nums text-brand ring-1 ring-brand/15">{hasMore ? `En az ${fmt(visibleLoads.length)} ilan` : `${fmt(visibleLoads.length)} ilan`}</span>
        </div>
      )}

      {!loading && (
        <div className="flex items-center gap-2 text-xs font-medium text-muted-foreground">
          <span className="min-w-0 flex-1 truncate">
            <span className="text-sm font-extrabold text-foreground">{fmt(visibleLoads.length)}{hasMore ? "+" : ""}</span> {hasMore ? "görüntülenen ilan" : "ilan"}
            {(from || to) && <span className="font-semibold text-foreground/70"> · {from || "Tümü"} → {to || "Tümü"}</span>}
          </span>
          {(hasExtraFilters || activeFilter !== "Tümü" || sourceFilter !== "all") && (
            <button type="button" onClick={clearAll} className="inline-flex h-9 shrink-0 items-center gap-1 rounded-full bg-brand/10 px-3 font-bold text-brand active:scale-95">
              <X className="size-3.5" /> Temizle
            </button>
          )}
          <label className="inline-flex shrink-0 items-center">
            <span className="sr-only">Sırala</span>
            <select value={sort} onChange={(e) => setSort(e.target.value as "new" | "near" | "far")} className="h-9 rounded-full border border-border bg-card px-3 text-xs font-semibold text-foreground">
              <option value="new">En yeni</option>
              <option value="near">Yakın → uzak</option>
              <option value="far">Uzak → yakın</option>
            </select>
          </label>
        </div>
      )}

      {/* İlan kartları */}
      {dataError ? (
        <div role="alert" className="rounded-3xl border border-amber-500/30 bg-amber-500/[0.06] px-5 py-10 text-center">
          <div className="mx-auto mb-3 grid size-14 place-items-center rounded-2xl bg-amber-500/10 text-amber-700 dark:text-amber-300">
            <PackageSearch className="size-7" />
          </div>
          <p className="text-base font-bold text-foreground">İlanlar şu anda doğrulanamıyor</p>
          <p className="mx-auto mt-2 max-w-sm text-sm leading-6 text-muted-foreground">{dataError}</p>
          <button type="button" onClick={onRetry} className="mt-5 inline-flex h-11 items-center justify-center rounded-xl bg-brand px-5 text-sm font-bold text-white transition-transform active:scale-95">Tekrar dene</button>
        </div>
      ) : loading ? (
        <div className="grid grid-cols-1 items-start gap-3 sm:gap-4 xl:grid-cols-2 xl:gap-5">
          {[0, 1, 2].map((i) => (
            <div key={i} className="animate-pulse overflow-hidden rounded-2xl border border-border bg-card p-4">
              <div className="flex items-center gap-3">
                <div className="size-11 rounded-2xl bg-muted" />
                <div className="flex-1 space-y-2">
                  <div className="h-3.5 w-2/5 rounded bg-muted" />
                  <div className="h-3 w-1/4 rounded bg-muted" />
                </div>
              </div>
              <div className="mt-4 h-10 rounded-xl bg-muted" />
              <div className="mt-4 space-y-2">
                <div className="h-3 w-full rounded bg-muted" />
                <div className="h-3 w-3/4 rounded bg-muted" />
              </div>
              <div className="mt-4 grid grid-cols-2 gap-2.5">
                <div className="h-12 rounded-xl bg-muted" />
                <div className="h-12 rounded-xl bg-muted" />
              </div>
            </div>
          ))}
        </div>
      ) : visibleLoads.length === 0 ? (
        <div className="rounded-3xl border border-dashed border-input bg-card px-6 py-14 text-center">
          <div className="mx-auto mb-4 grid size-16 place-items-center rounded-2xl bg-muted text-foreground/80">
            <PackageSearch className="size-8" />
          </div>
          <p className="text-base font-bold text-foreground">{hasMore ? "Henüz eşleşen ilan bulunamadı" : "Aramanıza uygun aktif ilan bulunamadı"}</p>
          <p className="mx-auto mt-1 max-w-xs text-sm text-muted-foreground">
            {hasMore
              ? "Daha fazla kayıt yüklenmedi. Devam ederek diğer ilanları da kontrol edebilirsiniz."
              : from && to
                ? `${from} → ${to} güzergâhında şu an ilan yok.`
                : "Filtrelerinizi değiştirmeyi veya arama teriminizi temizlemeyi deneyin."}
          </p>
          {from && to && (
            <div className="mt-4 flex flex-wrap justify-center gap-2">
              <button onClick={() => setTo("")} className="h-10 rounded-xl border border-input bg-card px-4 text-[13px] font-semibold text-foreground">
                Tüm {from} çıkışlı ilanlar
              </button>
              <button onClick={() => setFrom("")} className="h-10 rounded-xl border border-input bg-card px-4 text-[13px] font-semibold text-foreground">
                Tüm {to} ilanları
              </button>
            </div>
          )}
          {(activeFilter !== "Tümü" || sourceFilter !== "all" || hasExtraFilters) && (
            <button
              onClick={clearAll}
              className="mt-5 h-11 rounded-xl bg-primary px-6 text-sm font-semibold text-primary-foreground transition-colors hover:opacity-90"
            >
              Filtreleri Temizle
            </button>
          )}
        </div>
      ) : (
        <div className="grid grid-cols-1 items-start gap-3 sm:gap-4 xl:grid-cols-2 xl:gap-5">
          {renderedItems.map((load) => (
            <LoadCard
              key={load.id}
              load={load}
              searchQuery={searchQuery}
              isFavorite={favoriteSet.has(load.id)}
              onToggleFavorite={onToggleFavorite}
              onUserBlocked={onUserBlocked}
              onCitySearch={onCitySearch}
            />
          ))}
        </div>
      )}

      {hasHiddenLocal && <div ref={sentinelRef} aria-hidden className="h-8" />}

      {!loading && !hasHiddenLocal && hasMore && onLoadMore && (
        <div className="flex justify-center pt-2">
          <button
            onClick={onLoadMore}
            className="h-12 w-full rounded-xl border border-input bg-card px-6 text-sm font-semibold text-foreground transition-colors hover:bg-muted sm:w-auto"
          >
            Daha fazla ilan göster
          </button>
        </div>
      )}

      <CityPicker
        open={picker === "from"}
        title="Nereden"
        value={from}
        anchor={to}
        stat={to ? origStat : null}
        onClose={() => setPicker(null)}
        onPick={(c) => { setFrom(c); setPicker(null) }}
      />
      <CityPicker
        open={picker === "to"}
        title="Nereye"
        value={to}
        anchor={from}
        stat={from ? destStat : null}
        onClose={() => setPicker(null)}
        onPick={(c) => { setTo(c); setPicker(null) }}
      />

      {showBackToTop && (
        <button
          type="button"
          onClick={backToTop}
          aria-label="Sayfanın başına çık"
          title="Yukarı çık"
          className="fixed bottom-[calc(5.6rem+env(safe-area-inset-bottom))] right-4 z-[60] grid size-12 place-items-center rounded-full border border-white/25 bg-[#173b60] text-white shadow-[0_8px_24px_rgba(15,40,66,0.32)] transition-all hover:-translate-y-1 hover:bg-[#214f7b] active:scale-90 sm:bottom-6 sm:right-6"
        >
          <ArrowUp className="size-5" />
        </button>
      )}
    </div>
  )
}


/** Şehir seçici: arama kutusu + ilan sayılı liste. Seçilince klavye kapanır, pencere kapanır. */
function CityPicker({ open, title, value, anchor, stat, onClose, onPick }: {
  open: boolean
  title: string
  value: string
  anchor: string
  stat: CityStat | null
  onClose: () => void
  onPick: (city: string) => void
}) {
  const [q, setQ] = useState("")
  const inputRef = useRef<HTMLInputElement | null>(null)
  useEffect(() => { if (open) setQ("") }, [open])

  const all = useMemo(() => [...CITY_NAMES].sort(byTr), [])
  const term = foldSearch(q)
  // Tam kelime başlangıcı: "aksehir" yalnızca Akşehir'i bulur, Başakşehir'i değil
  const match = (c: string) => !term || (" " + foldSearch(c)).includes(" " + term)
  const known = stat && !stat.failed ? stat : null
  const keep = (c: string) => match(c) && (c !== anchor || c === value)
  const withCount = known ? all.filter((c) => keep(c) && (known.map.get(c) ?? 0) > 0).sort((a, b) => (known.map.get(b) ?? 0) - (known.map.get(a) ?? 0) || byTr(a, b)) : []
  const rest = all.filter((c) => keep(c) && !withCount.includes(c))

  const pick = (c: string) => {
    inputRef.current?.blur()
    ;(document.activeElement as HTMLElement | null)?.blur?.()
    onPick(c)
  }

  const row = (c: string, n?: number) => (
    <button key={c} type="button" onClick={() => pick(c)} className={cn("flex h-12 w-full items-center gap-3 rounded-xl px-3 text-left text-[15px] active:bg-muted", c === value ? "bg-brand/10 font-extrabold text-brand" : "font-semibold text-foreground")}>
      <span className="min-w-0 flex-1 truncate">{c}</span>
      {typeof n === "number" && <span className="shrink-0 rounded-full bg-emerald-500/10 px-2 py-0.5 text-xs font-bold tabular-nums text-emerald-600">{n} ilan</span>}
      {c === value && <Check className="size-4 shrink-0" />}
    </button>
  )

  return (
    <Sheet open={open} onClose={onClose} title={title}>
      <div className="flex min-h-0 flex-col">
        <div className="relative px-4 pb-2 pt-1">
          <Search aria-hidden className="pointer-events-none absolute left-7 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
          <input
            ref={inputRef}
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="Şehir ara…"
            enterKeyHint="done"
            autoComplete="off"
            onKeyDown={(e) => {
              if (e.key !== "Enter") return
              const first = withCount[0] ?? rest[0]
              if (first && term) pick(first)
              else inputRef.current?.blur()
            }}
            className="h-12 w-full rounded-xl border border-border bg-muted/50 pl-10 pr-3 text-base font-semibold outline-none focus:border-primary"
          />
        </div>
        <div className="max-h-[58dvh] overflow-y-auto overscroll-contain px-2 pb-[calc(1rem+env(safe-area-inset-bottom))]">
          {!term && (
            <button type="button" onClick={() => pick("")} className={cn("flex h-12 w-full items-center gap-3 rounded-xl px-3 text-left text-[15px] font-semibold active:bg-muted", !value && "text-brand")}>
              <span className="flex-1">Tüm Türkiye</span>
              {!value && <Check className="size-4" />}
            </button>
          )}
          {anchor && stat?.failed && !term && (
            <p role="status" className="mx-3 my-2 rounded-lg bg-amber-500/10 px-3 py-2 text-xs font-semibold text-amber-700 dark:text-amber-300">{anchor} için ilan sayıları şu anda doğrulanamadı. İller listeleniyor; sayı gösterilmiyor.</p>
          )}
          {anchor && known && !term && withCount.length === 0 && (
            <p className="px-3 py-2 text-xs font-semibold text-muted-foreground">{anchor} için eşleşen güzergâh ilanı bulunamadı</p>
          )}
          {withCount.length > 0 && <p className="px-3 pb-1 pt-2 text-[11px] font-bold uppercase tracking-wide text-muted-foreground">İlanı olanlar</p>}
          {withCount.map((c) => row(c, known?.map.get(c)))}
          {rest.length > 0 && withCount.length > 0 && <p className="px-3 pb-1 pt-3 text-[11px] font-bold uppercase tracking-wide text-muted-foreground">Diğer iller</p>}
          {rest.map((c) => row(c))}
          {withCount.length === 0 && rest.length === 0 && <p className="px-3 py-8 text-center text-sm text-muted-foreground">“{q}” bulunamadı</p>}
        </div>
      </div>
    </Sheet>
  )
}
