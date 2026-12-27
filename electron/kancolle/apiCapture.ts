import type { WebContentsView } from 'electron';
import type { ApiResponse, ApiMaster, ApiPort, ApiDeck, ApiShipData, ApiShip, ApiSortie, ApiSlotItems, ApiSlotItem, ApiBasic, ApiRecord, ApiNdock, ApiKdock, ApiMaterials, ApiUseItem, ApiQuestList, ApiRemodelSlot, ApiGetShip, ApiPowerup, ApiSupply, ApiSlotExchange } from './apiTypes';

interface PendingRequest { url: string; sessionId?: string; postData?: string }
interface CdpAttached { sessionId: string; targetInfo?: { url: string } }
interface CdpRequest { requestId: string; request: { url: string; postData?: string } }
interface CdpResponse { requestId: string; response: { url: string } }
interface CdpLoading { requestId: string }
interface CdpBody { body: string; base64Encoded?: boolean }

/*
 * Chrome DevTools Protocolで艦これのKCSAPI通信を捕捉し、データストアを更新するモジュール。
 * iframeを含む通信監視、追加APIの再取得、更新後データのReact UIへの通知を担当する。
 */
import runtime = require('../runtime');
import kancolleStore = require('./store');
import { getMainWindowTitle } from '../window/title';
import { getMapResource, mapCatalogStore } from './mapCatalog';
import { logMap } from './mapLog';
import type { ApiMapInfo } from './apiTypes';

function isCapturedUrl(url: string): boolean {
  try { return url.includes('/kcsapi/') || getMapResource(url) !== null; }
  catch { return false; }
}

// キャプチャ中の一時的なリクエスト情報マッピング
// (sessionId:requestId -> { url, sessionId, postData })
const pendingRequests = new Map<string, PendingRequest>();

// CDP の requestId はターゲットセッションごとに管理されるため、
// メイン画面と iframe のリクエストが衝突しない複合キーを使用する。
function createRequestKey(sessionId: string | undefined, requestId: string): string {
  return `${sessionId || 'main'}:${requestId}`;
}

// CDP を用いた API 通信のキャプチャ設定
export function setupApiCapture(view: WebContentsView | null | undefined): void {
  if (!view) return;
  const contents = view.webContents;

  if (contents.debugger.isAttached()) {
    contents.debugger.detach();
  }

  try {
    contents.debugger.attach('1.1');
  } catch (err) {
    console.error('Failed to attach debugger:', err);
    return;
  }

  // 子ターゲット（iframeなど）がアタッチされた際の処理、およびメッセージ処理
  contents.debugger.on('message', async (event, method, rawParams: unknown, sessionId) => {
    // iframeなどのサブターゲットが自動アタッチされた場合
    if (method === 'Target.attachedToTarget') {
      const params = rawParams as CdpAttached;
      const subSessionId = params.sessionId;
      const targetUrl = params.targetInfo ? params.targetInfo.url : "";
      console.log(`[CDP] サブフレームにデバッガーをアタッチしました: ${subSessionId} (URL: ${targetUrl})`);

      // 子ターゲットは待機状態でアタッチされる。起動直後の通信を取りこぼさないよう、
      // Network ドメインを有効化してからターゲットの実行を再開する。
      try {
        await contents.debugger.sendCommand('Network.enable', {}, subSessionId);
        console.log(`[CDP] サブフレームの Network ドメインを有効化しました: ${subSessionId}`);
      } catch (err) {
        console.error(`Failed to enable Network for target ${subSessionId}:`, err);
      } finally {
        try {
          await contents.debugger.sendCommand('Runtime.runIfWaitingForDebugger', {}, subSessionId);
        } catch (err) {
          console.error(`Failed to resume target ${subSessionId}:`, err);
        }
      }
    }

    // レスポンスだけでは変更内容が返らないAPIがあるため、POST内容も保持する。
    if (method === 'Network.requestWillBeSent') {
      const params = rawParams as CdpRequest;
      const url = params.request.url;
      if (isCapturedUrl(url)) {
        const requestKey = createRequestKey(sessionId, params.requestId);
        pendingRequests.set(requestKey, {
          url,
          sessionId,
          postData: params.request.postData || ''
        });
      }
    }

    // レスポンスヘッダー受信時
    if (method === 'Network.responseReceived') {
      const params = rawParams as CdpResponse;
      const url = params.response.url;
      if (isCapturedUrl(url)) {
        const requestId = params.requestId;
        const requestKey = createRequestKey(sessionId, requestId);
        // loadingFinished イベントでのボディ取得用にマッピングを保存
        const request = pendingRequests.get(requestKey) || {};
        pendingRequests.set(requestKey, { ...request, url, sessionId });
      }
    }

    // 通信データのダウンロード完了時 (レスポンスボディが確実に取得できるタイミング)
    if (method === 'Network.loadingFinished') {
      const params = rawParams as CdpLoading;
      const requestId = params.requestId;
      const requestKey = createRequestKey(sessionId, requestId);
      const req = pendingRequests.get(requestKey);
      if (req) {
        const { url, sessionId: reqSessionId, postData } = req;
        const mapResource = getMapResource(url);
        if (!mapResource) console.log(`[CDP] KCSAPI 通信のロードが完了しました: ${url} (Session: ${reqSessionId || 'main'})`);
        try {
          // ロード完了後にレスポンスボディを取得するため、データ未検出エラーは発生しない
          const result = await contents.debugger.sendCommand('Network.getResponseBody', { requestId }, reqSessionId) as CdpBody;
          const responseBody = result.base64Encoded ? Buffer.from(result.body, 'base64').toString('utf8') : result.body;
          if (mapResource) {
            const summary = await mapCatalogStore.capture(url, responseBody);
            if (summary.added === 0) {
              logMap('地図JSONを取得しました（新規IDなし・保存省略）', summary, false, false);
              return;
            }
            logMap('地図JSONを取得・保存しました（未訪問マスを含む）', summary);
            // ゲーム画面側のConsoleにも出力。コードにはJSONでエスケープした文字列だけを渡す。
            void contents.debugger.sendCommand('Runtime.evaluate', {
              expression: `console.info('[MapData]', ${JSON.stringify(summary)})`
            }, reqSessionId).catch(() => {});
          } else await handleKcsApiResponse(url, responseBody, postData);
        } catch (err) {
          if (mapResource) logMap('地図JSONの取得・解析・保存に失敗しました', { resource: mapResource.resource, error: String(err) }, true);
          else console.warn(`[CDP] レスポンスボディの取得に失敗しました ${url}:`, (err instanceof Error ? err.message : String(err)));
        } finally {
          pendingRequests.delete(requestKey);
        }
      }
    }

    // 通信エラーやキャンセル時
    if (method === 'Network.loadingFailed') {
      const params = rawParams as CdpLoading;
      const requestId = params.requestId;
      const requestKey = createRequestKey(sessionId, requestId);
      const request = pendingRequests.get(requestKey);
      if (request && getMapResource(request.url)) logMap('地図JSONの通信が失敗またはキャンセルされました', getMapResource(request.url), true);
      pendingRequests.delete(requestKey);
    }
  });

  // 自動アタッチを有効化 (別ドメイン of iframe 内の通信もキャプチャするため)
  contents.debugger.sendCommand('Target.setAutoAttach', {
    autoAttach: true,
    // Chromium 152ではOOPIFを待機させるとDMMのゲームフレームが黒画面の
    // まま停止することがある。通信の取りこぼしよりゲーム継続を優先する。
    waitForDebuggerOnStart: false,
    flatten: true // メインセッションにメッセージをフラット化して集約する
  }).then(() => {
    console.log('[CDP] Target.setAutoAttach を有効化しました');
  }).catch(err => {
    console.error('Failed to setAutoAttach:', err);
  });

  // メインフレームのネットワークキャプチャを有効化
  contents.debugger.sendCommand('Network.enable').then(() => {
    console.log('[CDP] メインフレームの Network ドメインを有効化しました');
  }).catch(err => {
    console.error('Failed to enable Network domain:', err);
  });
}

async function refreshKdocks(url: string, requestParams: URLSearchParams): Promise<boolean> {
  if (!runtime.gameView || runtime.gameView.webContents.isDestroyed()) return false;

  const apiToken = requestParams.get('api_token');
  if (!apiToken) {
    console.warn('[KCSAPI] 建造ドック再取得に必要なAPIトークンがありません');
    return false;
  }

  try {
    const refreshUrl = new URL('/kcsapi/api_get_member/kdock', url);
    const body = new URLSearchParams({
      api_token: apiToken,
      api_verno: requestParams.get('api_verno') || '1'
    });
    const response = await runtime.gameView.webContents.session.fetch(refreshUrl.toString(), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded'
      },
      body: body.toString(),
      credentials: 'include'
    });
    const responseBody = await response.text();
    if (!responseBody.startsWith('svdata=')) {
      throw new Error(`kdock returned HTTP ${response.status}`);
    }

    const parsed = JSON.parse(responseBody.substring(7)) as ApiResponse<ApiKdock[]>;
    if (parsed.api_result !== 1 || !Array.isArray(parsed.api_data)) {
      throw new Error(parsed.api_result_msg || 'kdock request failed');
    }

    kancolleStore.updateKdock(parsed.api_data);
    return true;
  } catch (err) {
    console.warn('[KCSAPI] 建造ドックの再取得に失敗しました:', (err instanceof Error ? err.message : String(err)));
    return false;
  }
}

async function refreshRecord(url: string, requestParams: URLSearchParams): Promise<boolean> {
  if (!runtime.gameView || runtime.gameView.webContents.isDestroyed()) return false;

  const apiToken = requestParams.get('api_token');
  if (!apiToken) {
    console.warn('[KCSAPI] 艦隊司令部情報の再取得に必要なAPIトークンがありません');
    return false;
  }

  try {
    const refreshUrl = new URL('/kcsapi/api_get_member/record', url);
    const body = new URLSearchParams({
      api_token: apiToken,
      api_verno: requestParams.get('api_verno') || '1'
    });
    const response = await runtime.gameView.webContents.session.fetch(refreshUrl.toString(), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded'
      },
      body: body.toString(),
      credentials: 'include'
    });
    const responseBody = await response.text();
    if (!responseBody.startsWith('svdata=')) {
      throw new Error(`record returned HTTP ${response.status}`);
    }

    const parsed = JSON.parse(responseBody.substring(7)) as ApiResponse<ApiRecord>;
    if (parsed.api_result !== 1 || !parsed.api_data) {
      throw new Error(parsed.api_result_msg || 'record request failed');
    }

    kancolleStore.updateRecord(parsed.api_data);
    return true;
  } catch (err) {
    console.warn('[KCSAPI] 艦隊司令部情報の再取得に失敗しました:', (err instanceof Error ? err.message : String(err)));
    return false;
  }
}

async function refreshMaterials(url: string, requestParams: URLSearchParams): Promise<boolean> {
  if (!runtime.gameView || runtime.gameView.webContents.isDestroyed()) return false;

  const apiToken = requestParams.get('api_token');
  if (!apiToken) {
    console.warn('[KCSAPI] 資材再取得に必要なAPIトークンがありません');
    return false;
  }

  try {
    const refreshUrl = new URL('/kcsapi/api_get_member/material', url);
    const body = new URLSearchParams({
      api_token: apiToken,
      api_verno: requestParams.get('api_verno') || '1'
    });
    const response = await runtime.gameView.webContents.session.fetch(refreshUrl.toString(), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded'
      },
      body: body.toString(),
      credentials: 'include'
    });
    const responseBody = await response.text();
    if (!responseBody.startsWith('svdata=')) {
      throw new Error(`material returned HTTP ${response.status}`);
    }

    const parsed = JSON.parse(responseBody.substring(7)) as ApiResponse<ApiMaterials>;
    if (parsed.api_result !== 1 || !Array.isArray(parsed.api_data)) {
      throw new Error(parsed.api_result_msg || 'material request failed');
    }

    kancolleStore.updateMaterials(parsed.api_data);
    return true;
  } catch (err) {
    console.warn('[KCSAPI] 資材の再取得に失敗しました:', (err instanceof Error ? err.message : String(err)));
    return false;
  }
}

async function refreshUseItems(url: string, requestParams: URLSearchParams): Promise<boolean> {
  if (!runtime.gameView || runtime.gameView.webContents.isDestroyed()) return false;

  const apiToken = requestParams.get('api_token');
  if (!apiToken) {
    console.warn('[KCSAPI] 保有アイテム再取得に必要なAPIトークンがありません');
    return false;
  }

  try {
    const refreshUrl = new URL('/kcsapi/api_get_member/useitem', url);
    const body = new URLSearchParams({
      api_token: apiToken,
      api_verno: requestParams.get('api_verno') || '1'
    });
    const response = await runtime.gameView.webContents.session.fetch(refreshUrl.toString(), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded'
      },
      body: body.toString(),
      credentials: 'include'
    });
    const responseBody = await response.text();
    if (!responseBody.startsWith('svdata=')) {
      throw new Error(`useitem returned HTTP ${response.status}`);
    }

    const parsed = JSON.parse(responseBody.substring(7)) as ApiResponse<ApiUseItem[]>;
    if (parsed.api_result !== 1 || !parsed.api_data) {
      throw new Error(parsed.api_result_msg || 'useitem request failed');
    }

    kancolleStore.updateUseItems(parsed.api_data);
    return true;
  } catch (err) {
    console.warn('[KCSAPI] 保有アイテムの再取得に失敗しました:', (err instanceof Error ? err.message : String(err)));
    return false;
  }
}

let questDataLoaded = false;
let questRefreshPromise: Promise<boolean> | null = null;

async function refreshQuestList(url: string, requestParams: URLSearchParams): Promise<boolean> {
  const gameView = runtime.gameView;
  if (!gameView || gameView.webContents.isDestroyed()) return false;

  const apiToken = requestParams.get('api_token');
  if (!apiToken) {
    console.warn('[KCSAPI] 任務一覧の取得に必要なAPIトークンがありません');
    return false;
  }

  // 母港APIが短時間に複数回処理されても、任務一覧の取得を重複させない。
  if (questRefreshPromise) return questRefreshPromise;

  questRefreshPromise = (async () => {
    try {
      const questUrl = new URL('/kcsapi/api_get_member/questlist', url);
      const questPages: { page: number; apiData: ApiQuestList }[] = [];
      let pageCount = 1;

      for (let page = 1; page <= pageCount; page += 1) {
        const body = new URLSearchParams({
          api_token: apiToken,
          api_verno: requestParams.get('api_verno') || '1',
          api_page_no: String(page),
          api_tab_id: '0'
        });
        const response = await gameView.webContents.session.fetch(questUrl.toString(), {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded'
          },
          body: body.toString(),
          credentials: 'include'
        });
        const responseBody = await response.text();
        if (!responseBody.startsWith('svdata=')) {
          throw new Error(`questlist returned HTTP ${response.status}`);
        }

        const parsed = JSON.parse(responseBody.substring(7)) as ApiResponse<ApiQuestList>;
        if (parsed.api_result !== 1 || !parsed.api_data) {
          throw new Error(parsed.api_result_msg || 'questlist request failed');
        }

        questPages.push({ page, apiData: parsed.api_data });
        if (page === 1) {
          pageCount = Math.max(1, Number(parsed.api_data.api_page_count) || 1);
        }
      }

      // 全ページの取得に成功してからまとめて反映し、途中までの状態を表示しない。
      kancolleStore.resetQuests();
      questPages.forEach(({ page, apiData }) => {
        kancolleStore.updateQuestList(apiData as ApiQuestList, page);
      });
      questDataLoaded = true;
      return true;
    } catch (err) {
      console.warn('[KCSAPI] ログイン後の任務一覧取得に失敗しました:', (err instanceof Error ? err.message : String(err)));
      return false;
    } finally {
      questRefreshPromise = null;
    }
  })();

  return questRefreshPromise;
}

async function handleKcsApiResponse(url: string, body: string, postData = ''): Promise<void> {
  if (!body || !body.startsWith('svdata=')) return;

  try {
    const jsonStr = body.substring(7); // "svdata="を除去
    const response = JSON.parse(jsonStr) as ApiResponse;

    if (response.api_result !== 1) return;

    const apiData = response.api_data;
    const pathname = new URL(url).pathname;
    const requestParams = new URLSearchParams(postData);
    let updated = false;
    let updatedNdock = false;
    let updatedKdock = false;
    let updatedQuest = false;
    let updatedSortie = false;
    let updatedMaterial = false;

    if (pathname.includes('/api_start2/getData')) {
      kancolleStore.updateMaster(apiData as ApiMaster);
      kancolleStore.mapGauges = {};
      // 新しいログインとして任務取得状態を初期化する。
      questDataLoaded = false;
      kancolleStore.resetQuests();
      kancolleStore.recordCapacity = null;
      updated = true;
      updatedQuest = true;
    } else if (pathname.includes('/api_get_member/mapinfo')) {
      kancolleStore.updateMapInfo(apiData as ApiMapInfo);
      updatedSortie = true;
    } else if (pathname.includes('/api_port/port')) {
      kancolleStore.clearSortie();
      updatedSortie = true;
      kancolleStore.updatePort(apiData as ApiPort);
      kancolleStore.updateSlotItems(apiData as ApiSlotItem[] | ApiSlotItems);
      // 保有数・最大枠も資材パネルへ反映する。
      updatedMaterial = true;
      if ((apiData as ApiSupply).api_material) {
        kancolleStore.updateMaterials((apiData as ApiSupply).api_material);
        updatedMaterial = true;
      }
      // 母港到着時に給糧艦などの保有アイテム数も取得する。
      updatedMaterial = await refreshUseItems(url, requestParams) || updatedMaterial;
      // 司令部情報画面を開かなくても、ゲーム集計済みの保有数を取得する。
      updatedMaterial = await refreshRecord(url, requestParams) || updatedMaterial;
      updated = true;
      updatedNdock = true;
      // port レスポンスに建造ドックが含まれない場合でも、母港到着時に
      // 明示的に再取得して4ドックの状態を表示できるようにする。
      updatedKdock = Array.isArray((apiData as ApiPort).api_kdock)
        ? true
        : await refreshKdocks(url, requestParams);
      // ログイン後の最初の母港到着時に全ページを取得する。
      // 失敗時は未取得のままなので、次回の母港到着時に再試行される。
      if (!questDataLoaded) {
        updatedQuest = await refreshQuestList(url, requestParams);
      }
    } else if (pathname.includes('/api_get_member/ship_deck')) {
      // 戦闘終了後の最新艦娘データ（耐久・Cond）とデッキ情報を反映する。
      // /ship_deck は /deck とレスポンス形式が異なるため先に判定する。
      kancolleStore.updateShip3(apiData as ApiShip[] | ApiShipData);
      updated = true;
    } else if (pathname.includes('/api_req_map/start')) {
      kancolleStore.updateSortie(apiData as ApiSortie, requestParams, true);
      updatedSortie = true;
    } else if (pathname.includes('/api_req_map/next')) {
      kancolleStore.updateSortie(apiData as ApiSortie, requestParams, false);
      updatedSortie = true;
    } else if (
      pathname.includes('/api_req_sortie/goback_port') ||
      pathname.includes('/api_req_combined_battle/goback_port')
    ) {
      kancolleStore.clearSortie();
      updatedSortie = true;
    } else if (pathname.includes('/api_get_member/deck')) {
      kancolleStore.updateDeck(apiData as ApiDeck[]);
      updated = true;
    } else if (pathname.includes('/api_get_member/ship3')) {
      kancolleStore.updateShip3(apiData as ApiShip[] | ApiShipData);
      updated = true;
    } else if (pathname.includes('/api_get_member/ship2')) {
      // 疲労回復アイテム使用後などにゲーム本体が取得する最新艦娘情報を反映する。
      kancolleStore.updateShip3(apiData as ApiShip[] | ApiShipData);
      updated = true;
    } else if (
      pathname.includes('/api_get_member/require_info') ||
      pathname.includes('/api_get_member/slot_item')
    ) {
      kancolleStore.updateSlotItems(apiData as ApiSlotItem[] | ApiSlotItems);
      updated = true;
      updatedMaterial = true;
    } else if (pathname.includes('/api_get_member/basic')) {
      kancolleStore.updateBasic(apiData as ApiBasic);
      updatedMaterial = true;
    } else if (pathname.includes('/api_get_member/record')) {
      // 艦隊司令部情報画面と同じ、ゲーム側で集計済みの保有数・最大数を優先する。
      kancolleStore.updateRecord(apiData as ApiRecord);
      updatedMaterial = true;
    } else if (pathname.includes('/api_get_member/ndock')) {
      kancolleStore.updateNdock(apiData as ApiNdock[]);
      updatedNdock = true;
    } else if (pathname.includes('/api_get_member/kdock')) {
      kancolleStore.updateKdock(apiData as ApiKdock[]);
      updatedKdock = true;
    } else if (pathname.includes('/api_get_member/material')) {
      kancolleStore.updateMaterials(apiData as ApiMaterials);
      updatedMaterial = true;
    } else if (pathname.includes('/api_get_member/useitem')) {
      kancolleStore.updateUseItems(apiData as ApiUseItem | ApiUseItem[]);
      updatedMaterial = true;
    } else if (pathname.includes('/api_get_member/questlist')) {
      kancolleStore.updateQuestList(apiData as ApiQuestList, requestParams.get('api_page_no'));
      updatedQuest = true;
    } else if (pathname.includes('/api_req_quest/')) {
      kancolleStore.updateQuestFromAction(pathname, requestParams);
      updatedQuest = true;
    } else if (pathname === '/kcsapi/api_req_kousyou/createitem') {
      // 開発失敗時も資源は消費されるため、成否にかかわらず実行後の確定値を取得する。
      updatedMaterial = await refreshMaterials(url, requestParams);
      // 新規装備の取得を保有数へ反映するため、ゲーム側の集計値も再取得する。
      updatedMaterial = await refreshRecord(url, requestParams) || updatedMaterial;
    } else if (pathname === '/kcsapi/api_req_kousyou/remodel_slot') {
      // 改修失敗時も資材は消費されるため、改修成否にかかわらず実行後の残量を反映する。
      const remodel = apiData as ApiRemodelSlot | null;
      if (remodel?.api_after_slot) {
        kancolleStore.updateSlotItems([remodel.api_after_slot], false);
        updated = true;
      }
      if (Array.isArray(remodel?.api_after_material)) {
        kancolleStore.updateMaterials(remodel.api_after_material);
        updatedMaterial = true;
      }
    } else if (pathname.includes('/api_req_kousyou/destroyitem')) {
      // レスポンスには廃棄後の装備一覧がないため、送信した保有装備IDを差分削除する。
      // destroyitem と destroyitem2 の両方を同じ前方一致で扱う。
      kancolleStore.removeDestroyedSlotItems(requestParams);
      updatedMaterial = true;
      // 装備一覧が未取得、または開発後の差分が未反映でも、保有数は確定値に合わせる。
      updatedMaterial = await refreshRecord(url, requestParams) || updatedMaterial;
      updatedMaterial = await refreshMaterials(url, requestParams) || updatedMaterial;
    } else if (pathname === '/kcsapi/api_req_kaisou/remodeling') {
      // 改造で初期装備が増えた場合も、ゲーム側の保有数をすぐに反映する。
      updatedMaterial = await refreshRecord(url, requestParams);
    } else if (pathname.includes('/api_req_kaisou/powerup')) {
      // 改修不成功でも素材は消費される。装備を残す指定は送信フラグに従う。
      kancolleStore.removePowerupMaterials(requestParams);
      const powerup = apiData as ApiPowerup | null;
      if (powerup?.api_ship) kancolleStore.updateShip3([powerup.api_ship]);
      if (powerup?.api_deck) kancolleStore.updateDeck(powerup.api_deck);
      updated = true;
      updatedMaterial = true;
    } else if (pathname.includes('/api_req_kousyou/destroyship')) {
      // 艦娘解体・装備廃棄で獲得した4資源を、処理完了直後の確定値で反映する。
      kancolleStore.removeDestroyedShips(requestParams);
      updated = true;
      updatedMaterial = true;
      updatedMaterial = await refreshMaterials(url, requestParams) || updatedMaterial;
    } else if (
      pathname.includes('/api_req_kousyou/createship') ||
      pathname.includes('/api_req_kousyou/createship_speedchange') ||
      pathname.includes('/api_req_kousyou/getship')
    ) {
      if (pathname.includes('/api_req_kousyou/getship')) {
        // 建造艦と同時に得た初期装備は差分追加し、既存装備一覧を消さない。
        const createdShip = (apiData as ApiGetShip | null)?.api_ship;
        if (createdShip) {
          kancolleStore.updateShip3([createdShip]);
        }
        kancolleStore.updateSlotItems(apiData as ApiSlotItem[] | ApiSlotItems, false);
        updated = true;
        updatedMaterial = true;
        // 通常建造・大型建造とも、受取で増えた艦娘と初期装備の保有数を確定値へ更新する。
        updatedMaterial = await refreshRecord(url, requestParams) || updatedMaterial;
      }
      // 建造開始・高速建造・受取後は、サーバー上の正確なドック状態を再取得する。
      updatedKdock = await refreshKdocks(url, requestParams);
    } else if (pathname.includes('/api_req_hokyu/')) {
      // 艦載機補充・艦隊全補給・まとめて補給の搭載数を即時反映する。
      updated = kancolleStore.updateSupply(apiData as ApiSupply);
      if (apiData && Array.isArray((apiData as ApiSupply).api_material)) {
        kancolleStore.updateMaterials((apiData as ApiSupply).api_material);
        updatedMaterial = true;
      }
      // 補給レスポンスの形式に依存せず、消費後の燃料・弾薬・ボーキを確定値で反映する。
      updatedMaterial = await refreshMaterials(url, requestParams) || updatedMaterial;
    } else if (pathname.includes('/api_req_air_corps/supply')) {
      // 基地航空隊の補充後は、消費された4資源をサーバー上の確定値で反映する。
      updatedMaterial = await refreshMaterials(url, requestParams);
    } else if (pathname.includes('/api_req_hensei/change')) {
      kancolleStore.updateDeckFromChange(requestParams);
      updated = true;
    } else if (pathname.includes('/api_req_hensei/preset_select')) {
      // プリセット展開時は変更後のデッキがレスポンスに含まれる。
      kancolleStore.updateDeck(Array.isArray(apiData) ? apiData as ApiDeck[] : [apiData as ApiDeck]);
      updated = true;
    } else if (pathname.includes('/api_req_member/itemuse')) {
      // 保有アイテムの使用後は、消費後の個数を再取得する。
      updatedMaterial = await refreshUseItems(url, requestParams);
    } else if (
      pathname.includes('/api_req_kaisou/slotset') ||
      pathname.includes('/api_req_kaisou/slot_deprive') ||
      pathname.includes('/api_req_kaisou/unsetslot_all') ||
      pathname.includes('/api_req_kaisou/slot_exchange_index')
    ) {
      kancolleStore.updateShipSlots(pathname, requestParams, apiData as ApiSlotExchange);
      updated = true;
    } else if (pathname.includes('/api_req_nyukyo/speedchange')) {
      kancolleStore.completeRepair(requestParams);
      updated = true;
      updatedNdock = true;
      // 高速修復後のバケツ数を母港へ戻る前に反映する。
      updatedMaterial = await refreshMaterials(url, requestParams);
    } else if (pathname.includes('/api_req_nyukyo/start')) {
      if (Number(requestParams.get('api_highspeed')) === 1) {
        // 入渠開始と同時に高速修復材を使用した場合
        kancolleStore.completeRepair(requestParams);
        updated = true;
        updatedNdock = true;
      }
      // 通常入渠の燃料・鋼材、高速修復時のバケツを確定値で反映する。
      updatedMaterial = await refreshMaterials(url, requestParams);
    }

    if (updated) {
      if (runtime.mainWindow && !runtime.mainWindow.isDestroyed()) {
        // 再ログイン時は前回の旗艦名を使わず、母港情報を受け取るまで初期タイトルに戻す。
        const flagshipName = pathname.includes('/api_start2/getData')
          ? undefined
          : kancolleStore.getFirstFleetFlagshipName();
        runtime.mainWindow.setTitle(getMainWindowTitle(flagshipName));
      }
      sendFleetDataToUi();
    }
    if (updatedNdock) {
      sendNdockDataToUi();
    }
    if (updatedKdock) {
      sendKdockDataToUi();
    }
    if (updatedQuest || ((updated || updatedMaterial) && kancolleStore.quests[1144]?.state === 2)) {
      sendQuestDataToUi();
    }
    if (updatedSortie) {
      sendSortieDataToUi();
      if (pathname.includes('/api_req_map/start') || pathname.includes('/api_req_map/next')) {
        try {
          const summary = await mapCatalogStore.observeSortie(apiData as ApiSortie);
          if (summary) logMap(summary.added > 0
            ? '出撃情報を照合・保存しました'
            : '出撃情報を照合しました（新規IDなし・保存省略）', summary, false, summary.added > 0);
        } catch (error) { logMap('出撃情報の保存に失敗しました', String(error), true); }
      }
    }
    if (updatedMaterial) {
      sendMaterialDataToUi();
    }
  } catch (err) {
    console.error('Error parsing API response:', err);
  }
}

// UI (React) への資材データ送信
function sendMaterialDataToUi() {
  if (runtime.mainWindow) {
    const materialData = kancolleStore.getFormattedMaterials();
    runtime.mainWindow.webContents.send('kancolle:material-data', materialData);
  }
}

// UI (React) への艦隊データ送信
function sendFleetDataToUi() {
  if (runtime.shipInfoWindow && !runtime.shipInfoWindow.isDestroyed()) {
    runtime.shipInfoWindow.webContents.send('kancolle:ship-data', kancolleStore.getFormattedShips());
  }
  if (runtime.mainWindow) {
    const fleetData = kancolleStore.getFormattedFleets();
    runtime.mainWindow.webContents.send('kancolle:fleet-data', fleetData);
  }
}

// UI (React) への入渠ドックデータ送信
function sendNdockDataToUi() {
  if (runtime.mainWindow) {
    const ndockData = kancolleStore.getFormattedNdocks();
    runtime.mainWindow.webContents.send('kancolle:ndock-data', ndockData);
  }
}

// UI (React) への建造ドックデータ送信
function sendKdockDataToUi() {
  if (runtime.mainWindow) {
    const kdockData = kancolleStore.getFormattedKdocks();
    runtime.mainWindow.webContents.send('kancolle:kdock-data', kdockData);
  }
}

// UI (React) への進行中任務データ送信
function sendQuestDataToUi() {
  if (runtime.mainWindow) {
    const questData = kancolleStore.getFormattedQuests();
    runtime.mainWindow.webContents.send('kancolle:quest-data', questData);
  }
}

function sendSortieDataToUi() {
  if (runtime.mainWindow) {
    runtime.mainWindow.webContents.send('kancolle:sortie-data', kancolleStore.getFormattedSortie());
  }
}

