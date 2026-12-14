import test from "node:test"
import assert from "node:assert/strict"
import { matchesSelectedRoute } from "../lib/listing-route-match"

test("iki uç seçiliyken yönü belli olmayan ilan eşleşmez", () => {
  assert.equal(matchesSelectedRoute({ cities: ["Konya", "Bursa"] } as any, "Konya", "Bursa"), false)
})

test("tek yön filtresi yalnızca doğru yönde çözümlenmiş ilanı alır", () => {
  assert.equal(matchesSelectedRoute({ fromCity: "Konya", toCity: "Bursa" }, "Konya", ""), true)
  assert.equal(matchesSelectedRoute({ fromCity: "Bursa", toCity: "Konya" }, "Konya", ""), false)
  assert.equal(matchesSelectedRoute({ toCity: "Bursa" }, "Konya", ""), false)
})

test("çoklu varışta ana ve ek varış şehirleri eşleşir", () => {
  const load = { fromCity: "Konya", toCity: "Bursa", destinations: ["Bursa", "Ankara"] }
  assert.equal(matchesSelectedRoute(load, "Konya", "Bursa"), true)
  assert.equal(matchesSelectedRoute(load, "Konya", "Ankara"), true)
  assert.equal(matchesSelectedRoute(load, "Bursa", "Konya"), false)
})

test("iki filtre de boşsa listeyi daraltmaz", () => {
  assert.equal(matchesSelectedRoute({}, "", ""), true)
})
