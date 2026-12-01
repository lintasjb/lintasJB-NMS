/**
 * Katalog basemap yang tersedia. Hanya dua pilihan yang dipertahankan:
 * Dark Gray (dark mode) dan Google Satellite Hybrid (citra satelit + label).
 * Custom XYZ tetap bisa ditambahkan dari Pengaturan → Peta & Basemap.
 */
export const BASEMAPS = [
  {
    id: 'esriDark',
    name: 'Dark Gray',
    group: 'Gelap',
    url: 'https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}',
    maxZoom: 19,
    maxNativeZoom: 16,
    attribution: 'Tiles &copy; Esri, HERE, Garmin, &copy; OpenStreetMap contributors',
    dark: true,
    accent: '#111827',
  },
  {
    id: 'googleHybrid',
    name: 'Google Satellite Hybrid',
    group: 'Satelit',
    url: 'https://{s}.google.com/vt/lyrs=s,h&x={x}&y={y}&z={z}',
    subdomains: ['mt0', 'mt1', 'mt2', 'mt3'],
    maxZoom: 22,
    maxNativeZoom: 20,
    attribution: 'Tiles &copy; Google Maps',
    dark: true,
    accent: '#25405a',
  },
];

/** Pemetaan id basemap lama ke pilihan yang masih tersedia. */
export const LEGACY_BASEMAP_IDS = {
  cartoDark: 'esriDark',
  cartoLight: 'esriDark',
  cartoVoyager: 'googleHybrid',
};

export const BASEMAP_IDS = new Set(BASEMAPS.map((b) => b.id));

export default BASEMAPS;
