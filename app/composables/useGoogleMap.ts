import { Loader } from '@googlemaps/js-api-loader'
import { currentAccessToken } from '~/utils/api'

/** `el` に Google Map を 1 枚だけ作る。鍵が無い・読み込めないときは `loadError` に理由を入れて null を返す。 */
export function useGoogleMap(el: Ref<HTMLDivElement | null>) {
  const loadError = ref<string | null>(null)
  let map: google.maps.Map | null = null
  let markerLib: google.maps.MarkerLibrary | null = null

  async function ensureMap(): Promise<{ map: google.maps.Map, markerLib: google.maps.MarkerLibrary } | null> {
    if (map && markerLib) return { map, markerLib }
    try {
      // GOOGLEMAP_KEY_SECRET は Cloudflare Secrets Store binding なので server route
      // 経由で解決した文字列を取得する (vid-check / net780 と同じ endpoint を共用)。
      // 同一オリジンなので cookie (`logi_auth_token`) は自動で載るが、cookie の無い
      // 経路でも通るよう `Authorization: Bearer` も明示する — 鍵を返す口が
      // `requireAuth` を通すようになった (Refs #988)。
      const mapKeyToken = currentAccessToken()
      const { key } = await $fetch('/api/vid-check/map-key', {
        headers: mapKeyToken ? { authorization: `Bearer ${mapKeyToken}` } : {},
      })
      if (!key) {
        loadError.value = 'Google Maps API key が未設定です (GOOGLEMAP_KEY_SECRET)'
        return null
      }
      const loader = new Loader({ apiKey: key, version: 'weekly' })
      const { Map } = await loader.importLibrary('maps')
      markerLib = await loader.importLibrary('marker')
      if (!el.value) return null
      map = new Map(el.value, {
        center: { lat: 35.0, lng: 135.0 },
        zoom: 5,
        // AdvancedMarkerElement は有効な mapId を要求する (DEMO_MAP_ID で登録不要)。
        mapId: 'DEMO_MAP_ID',
      })
      return { map, markerLib }
    }
    catch (e) {
      loadError.value = e instanceof Error ? e.message : String(e)
      return null
    }
  }
  return { ensureMap, loadError }
}
