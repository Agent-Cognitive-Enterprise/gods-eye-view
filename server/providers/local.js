import { openAqProxy } from './openAq.js';
import { airQualityFieldProxy } from './airQualityField.js';
import { openSkyProxy } from './aircraft/opensky.js';
import {
  amateurSatellitesProxy,
  celestrakProxy,
  rocketLaunchesProxy,
} from './space.js';
import { issTelemetryProxy } from './space/issTelemetry.js';
import { tomtomProxy } from './traffic.js';
import { firmsProxy } from './firms.js';
import { terrainHeightsProxy } from './terrain.js';
import { adsbdbProxy } from './aircraft/enrichment.js';
import { overpassProxy } from './overpass.js';
import { militaryInstallationsProxy } from './military-installations.js';
import { regionalBriefProxy } from './regional/briefing.js';
import { geocodeProxy, NOMINATIM_CACHE_DIR } from './regional/place.js';
import { weatherEffectsProxy } from './regional/weather-effects.js';
import { airQualityModelProxy } from './regional/air-quality-model.js';
import { cctvProxy } from './cctv.js';
import { defaultSourceRoot } from './common/source-root.js';
import { radioBrowserProxy } from './radio.js';
import { gbfsProxy } from './gbfs.js';
import { localReceiversProxy } from './local-receivers.js';
import { transitProxy } from './transit.js';
import { railProxy } from './rail.js';
import { adsbLolProxy } from './aircraft/adsb-lol.js';
import { aisLiveProxy } from './vessels/ais-live.js';
import { trackBackfillProxies } from './aircraft/tracks.js';
import { openAiRealtimeProxy } from './openai.js';
import { geminiLiveProxy } from './gemini.js';
import { googlePlacesContextProxy } from './places.js';
import { mapillaryProxy } from './mapillary.js';
import { keySetupEndpoint } from '../standalone/key-setup.js';
import { weatherProxy } from './weather.js';
import { firePerimetersProxy } from './firePerimeters.js';
import { gnssIntegrityProxy } from './gnssIntegrity.js';
import { createGhostMapsWatcher, ghostMapsProxy } from './ghostMaps.js';
import { shipwrecksProxy } from './shipwrecks.js';
import { intelProxy } from './intel/index.js';
import { airSeaProxy } from './airsea/index.js';
import { bankingAccessProxy } from './bankingAccess/index.js';
import { createAirSeaHub } from './airsea/signals.js';
import { localVoiceProxy } from './localVoice/index.js';
import { droneAirspaceProxy } from './droneAirspace.js';
import { newsProxy } from './news.js';
import { inaturalistProxy } from './inaturalist/observations.js';
import { acartiaProxy } from './acartia.js';
import { cycloneProxy } from './cyclones.js';
import { windProxy } from './wind.js';
import {
  exitWithLauncher,
  isIsolatedInstance,
  isolatedTrackRefusal,
} from './isolation.js';
import { libraryProxy } from './library.js';
import { createResourceMonitor, resourcesProxy } from './resources/index.js';
import { layerCountsEndpoint } from './common/layerCounts.js';

/**
 * Construct the local provider plugins in their established order.
 * `realtime` configures OpenAI; `gemini` explicitly opts into Gemini Live.
 * `nominatimStorageDir` is the absolute geocode cache directory; it defaults
 * to NOMINATIM_CACHE_DIR. `layerCountWarmup: false` keeps `/api/layer-counts`
 * to cached data only.
 */
function localProviderPlugins({
  realtime,
  gemini,
  nominatimStorageDir = NOMINATIM_CACHE_DIR,
  layerCountWarmup = true,
} = {}) {
  // One GhostMaps watcher serves both the map layer and early-warning ingestion.
  const ghostMapsWatcher = createGhostMapsWatcher();
  // Air & Sea results reach the early-warning Autopilot through one hub.
  const airSeaHub = createAirSeaHub();
  // Fork: the RESOURCES panel's registry of background jobs, and its figures.
  const resources = createResourceMonitor();
  // A staging server has no business near a single-use or quota-bound connection.
  const isolated = isIsolatedInstance();
  if (isolated) exitWithLauncher();
  const countReaders = {};
  function withCount(layerId, provider) {
    const { readLayerCount: read, warmLayerCount: warm } = provider.api;
    countReaders[layerId] = { read, warm: layerCountWarmup ? warm : undefined };
    return provider;
  }
  return [
    ...(isolated ? [] : [withCount('flights', openSkyProxy())]),
    withCount('satellites', celestrakProxy()),
    amateurSatellitesProxy(),
    issTelemetryProxy(),
    tomtomProxy(),
    withCount('local-firms', firmsProxy()),
    rocketLaunchesProxy(),
    terrainHeightsProxy(),
    adsbdbProxy(),
    overpassProxy(),
    militaryInstallationsProxy(),
    regionalBriefProxy(),
    geocodeProxy({ storageDir: nominatimStorageDir }),
    weatherEffectsProxy(),
    withCount('cctv', cctvProxy({ sourceRoot: defaultSourceRoot })),
    radioBrowserProxy(),
    gbfsProxy(),
    localReceiversProxy(),
    transitProxy(),
    railProxy(),
    adsbLolProxy(),
    ...(isolated ? [] : [withCount('ais-live-vessels', aisLiveProxy())]),
    // Fork: ahead of the backfill, so a staging server never calls OpenSky.
    ...(isolated ? [isolatedTrackRefusal()] : []),
    trackBackfillProxies(),
    openAiRealtimeProxy({ realtime }),
    ...(gemini ? [geminiLiveProxy({ realtime: gemini })] : []),
    googlePlacesContextProxy(),
    windProxy(),
    weatherProxy(),
    cycloneProxy(),
    openAqProxy(),
    airQualityFieldProxy(),
    airQualityModelProxy(),
    mapillaryProxy(),
    firePerimetersProxy(),
    gnssIntegrityProxy(),
    libraryProxy(),
    ghostMapsProxy({ watcher: ghostMapsWatcher }),
    shipwrecksProxy(),
    intelProxy({ ghostMapsWatcher, airSeaHub, resources: resources.registry }),
    airSeaProxy({ hub: airSeaHub, resources: resources.registry }),
    resourcesProxy({ monitor: resources }),
    bankingAccessProxy(),
    localVoiceProxy(),
    droneAirspaceProxy(),
    newsProxy(),
    inaturalistProxy(),
    acartiaProxy(),
    layerCountsEndpoint(countReaders),
    keySetupEndpoint(),
  ];
}

export { localProviderPlugins };
