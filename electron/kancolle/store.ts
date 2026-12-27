import type { ApiMaterials, ApiUseItem, ApiRecord, ApiBasic, ApiMaster, ApiSortie, ApiPort, ApiDeck, ApiSlotExchange, ApiSupply, ApiShip, ApiShipData, ApiSlotItem, ApiSlotItems, ApiNdock, ApiKdock, ApiQuestList } from './apiTypes';
import type { StoreState, StoredDeck } from './storeTypes';
import type { ApiMapInfo } from './apiTypes';
import { getMapGaugeBoss, MAP_GAUGE_BOSSES } from '../../src/mapGaugeBosses';
import type { ShipInfoData, MaterialData, FleetData, EquipmentData, ShipData, NdockData, KdockData, QuestData, SortieData } from '../../shared/kancolle';

/*
 * 艦これAPIから受信したマスタ・艦隊・装備・資材・ドック・任務・出撃情報を保持するデータストア。
 * API形式のデータ更新と、React UIへ渡す表示用データへの整形を担当する。
 */
const AIRCRAFT_ITEM_TYPES = new Set([
  6, 7, 8, 9, 10, 11, 25, 26, 41, 45, 47, 48, 49, 53, 56, 57, 58, 59, 94
]);
const SLOT_ITEM_RESERVED_CAPACITY = 3;
const SANMA_EXPANSION_QUEST_ID = 1144;

// 艦これのデータを管理するデータストア
const initialState: StoreState = {
  shipsMaster: {},     // api_id -> { name, type, maxeq }
  slotitemsMaster: {}, // api_id -> { name, type }
  missionsMaster: {},  // api_id -> name
  mapAreasMaster: {},  // api_id -> { name, type }
  mapsMaster: {},      // "areaId-mapNo" -> { name }
  mapGauges: {},       // "areaId-mapNo" -> current gauge index
  ships: {},           // api_id -> ship dynamic info
  decks: [],           // [fleet1, fleet2, fleet3, fleet4]
  slotItems: {},       // api_id -> { slotitemId, level, alv }
  ndocks: [],          // repair docks
  kdocks: [],          // construction docks
  quests: {},          // quest id -> quest
  questPages: {},      // page number -> quest ids
  sortie: null,        // current sortie information
  materials: {},       // api_id -> value
  useItems: {},        // api_id -> count
  maxShips: 0,         // maximum ship capacity
  maxSlotItems: 0,     // maximum equipment capacity
  recordCapacity: null, // record API's game-calculated ownership/capacity counts

};

const kancolleStore = {
  ...initialState,

  updateMaterials(apiMaterial: ApiMaterials | null | undefined): void {
    if (!Array.isArray(apiMaterial)) return;
    if (apiMaterial.length === 0) return;

    if (typeof apiMaterial[0] === 'object' && apiMaterial[0] !== null) {
      apiMaterial.forEach(m => {
        if (m && typeof m === 'object' && m.api_id) {
          this.materials[m.api_id] = m.api_value;
        }
      });
    } else {
      if (apiMaterial.length >= 4) {
        this.materials[1] = Number(apiMaterial[0]);
        this.materials[2] = Number(apiMaterial[1]);
        this.materials[3] = Number(apiMaterial[2]);
        this.materials[4] = Number(apiMaterial[3]);
      }
      if (apiMaterial.length >= 8) {
        this.materials[5] = Number(apiMaterial[4]);
        this.materials[6] = Number(apiMaterial[5]);
        this.materials[7] = Number(apiMaterial[6]);
        this.materials[8] = Number(apiMaterial[7]);
      }
    }
  },

  updateUseItems(apiUseItems: ApiUseItem | ApiUseItem[] | null | undefined): void {
    if (Array.isArray(apiUseItems)) this.useItems = {};
    const items = Array.isArray(apiUseItems) ? apiUseItems : [apiUseItems];
    // 保有数0のアイテムがレスポンスから省略されても古い値を残さない。
    this.useItems[54] = 0;
    this.useItems[59] = 0;
    items.forEach(item => {
      if (item && Number.isFinite(Number(item.api_id))) {
        this.useItems[Number(item.api_id)] = Number(item.api_count) || 0;
      }
    });
  },

  getFormattedMaterials(): MaterialData {
    const recordCapacity = this.recordCapacity;
    return {
      fuel: this.materials[1] || 0,
      ammo: this.materials[2] || 0,
      steel: this.materials[3] || 0,
      bauxite: this.materials[4] || 0,
      burner: this.materials[5] || 0,
      bucket: this.materials[6] || 0,
      devco: this.materials[7] || 0,
      screw: this.materials[8] || 0,
      mamiya: this.useItems[54] || 0,
      irako: this.useItems[59] || 0,
      shipCount: recordCapacity ? recordCapacity.shipCount : Object.keys(this.ships).length,
      maxShips: recordCapacity ? recordCapacity.maxShips : this.maxShips,
      slotItemCount: recordCapacity ? recordCapacity.slotItemCount : Object.keys(this.slotItems).length,
      maxSlotItems: recordCapacity ? recordCapacity.maxSlotItems : this.maxSlotItems
    };
  },

  updateRecord(apiData: ApiRecord | null | undefined): void {
    if (!apiData || !Array.isArray(apiData.api_ship) || !Array.isArray(apiData.api_slotitem)) return;
    if (apiData.api_ship.length < 2 || apiData.api_slotitem.length < 2) return;

    this.recordCapacity = {
      shipCount: Number(apiData.api_ship[0]) || 0,
      maxShips: Number(apiData.api_ship[1]) || 0,
      slotItemCount: Number(apiData.api_slotitem[0]) || 0,
      maxSlotItems: Number(apiData.api_slotitem[1]) > 0
        ? Number(apiData.api_slotitem[1]) + SLOT_ITEM_RESERVED_CAPACITY
        : 0
    };
  },

  updateBasic(apiBasic: ApiBasic | null | undefined): void {
    if (!apiBasic) return;
    this.maxShips = Number(apiBasic.api_max_chara) || 0;
    const maxSlotItems = Number(apiBasic.api_max_slotitem) || 0;
    this.maxSlotItems = maxSlotItems > 0
      ? maxSlotItems + SLOT_ITEM_RESERVED_CAPACITY
      : 0;
  },

  updateMaster(apiData: ApiMaster): void {
    if (apiData.api_mst_ship) {
      apiData.api_mst_ship.forEach(s => {
        this.shipsMaster[s.api_id] = {
          name: s.api_name,
          type: s.api_stype,
          maxeq: s.api_maxeq || []
        };
      });
    }
    if (apiData.api_mst_slotitem) {
      apiData.api_mst_slotitem.forEach(item => {
        this.slotitemsMaster[item.api_id] = {
          name: item.api_name,
          type: item.api_type ? item.api_type[2] : 0,
          tyku: item.api_tyku || 0
        };
      });
    }
    if (apiData.api_mst_mission) {
      apiData.api_mst_mission.forEach(m => {
        this.missionsMaster[m.api_id] = m.api_name;
      });
    }
    if (apiData.api_mst_maparea) {
      apiData.api_mst_maparea.forEach(area => {
        this.mapAreasMaster[area.api_id] = {
          name: area.api_name,
          type: area.api_type
        };
      });
    }
    if (apiData.api_mst_mapinfo) {
      apiData.api_mst_mapinfo.forEach(map => {
        this.mapsMaster[`${map.api_maparea_id}-${map.api_no}`] = {
          name: map.api_name
        };
      });
    }
  },

  updateMapInfo(apiData: ApiMapInfo | null | undefined): void {
    if (!Array.isArray(apiData?.api_map_info)) return;
    for (const map of apiData.api_map_info) {
      if (!map || !Number.isSafeInteger(map.api_id) || map.api_id <= 0) continue;
      const key = `${Math.floor(map.api_id / 10)}-${map.api_id % 10}`;
      // 全ゲージクリア後は段階が省略・初期化されても最終ボスを表示する。
      // 未クリア時は現在の段階に従い、月次リセット後は第1段階へ戻す。
      const bosses = MAP_GAUGE_BOSSES[key];
      const gaugeNo = map.api_cleared === 1 && bosses
        ? Math.max(...Object.keys(bosses).map(Number))
        : map.api_gauge_num === undefined ? 1 : map.api_gauge_num;
      if (Number.isSafeInteger(gaugeNo) && gaugeNo > 0) this.mapGauges[key] = gaugeNo;
      else delete this.mapGauges[key];
    }
  },

  updateSortie(apiData: ApiSortie | null | undefined, requestParams: URLSearchParams, isStart: boolean): void {
    if (!apiData) return;

    const mapAreaId = Number(apiData.api_maparea_id);
    const mapInfoNo = Number(apiData.api_mapinfo_no);
    if (!Number.isFinite(mapAreaId) || !Number.isFinite(mapInfoNo)) return;

    const previous = this.sortie;
    const deckId = isStart
      ? Number(requestParams.get('api_deck_id'))
      : previous?.deckId;
    const area = this.mapAreasMaster[mapAreaId];
    const map = this.mapsMaster[`${mapAreaId}-${mapInfoNo}`];

    this.sortie = {
      deckId: typeof deckId === 'number' && Number.isFinite(deckId) ? deckId : null,
      mapAreaId,
      mapInfoNo,
      areaName: area?.name || '',
      mapName: map?.name || '',
      cellNo: Number(apiData.api_no) || 0,
      bossCellNo: Number(apiData.api_bosscell_no) || 0,
      isEvent: Boolean(apiData.api_eventmap),
      eventMap: apiData.api_eventmap
        ? {
            nowHp: Number(apiData.api_eventmap.api_now_maphp) || 0,
            maxHp: Number(apiData.api_eventmap.api_max_maphp) || 0
          }
        : null
    };
  },

  clearSortie(): void {
    this.sortie = null;
  },

  getFormattedSortie(): SortieData | null {
    if (!this.sortie) return null;
    const { mapAreaId, mapInfoNo } = this.sortie;
    const gaugeNo = this.mapGauges[`${mapAreaId}-${mapInfoNo}`] ?? null;
    return { ...this.sortie, gaugeNo, bossLabel: getMapGaugeBoss(mapAreaId, mapInfoNo, gaugeNo) };
  },

  updatePort(apiData: ApiPort): void {
    this.updateBasic(apiData.api_basic);
    if (apiData.api_ship) {
      this.ships = {};
      apiData.api_ship.forEach(s => {
        this.ships[s.api_id] = {
          id: s.api_id,
          shipId: s.api_ship_id,
          lv: s.api_lv,
          nowhp: s.api_nowhp,
          maxhp: s.api_maxhp,
          cond: s.api_cond,
          slots: s.api_slot,
          slotEx: s.api_slot_ex || -1,
          onslot: s.api_onslot || [],
          karyoku: s.api_karyoku ? s.api_karyoku[0] : 0,
          raisou: s.api_raisou ? s.api_raisou[0] : 0,
          taiku: s.api_taiku ? s.api_taiku[0] : 0,
          soukou: s.api_soukou ? s.api_soukou[0] : 0,
          kaihi: s.api_kaihi ? s.api_kaihi[0] : 0,
          taisen: s.api_taisen ? s.api_taisen[0] : 0,
          sakuteki: s.api_sakuteki ? s.api_sakuteki[0] : 0,
          lucky: s.api_lucky ? s.api_lucky[0] : 0,
          soku: s.api_soku,
          leng: s.api_leng
        };
      });
    }
    if (apiData.api_deck_port) {
      this.decks = apiData.api_deck_port.map(deck => {
        return {
          id: deck.api_id,
          name: deck.api_name,
          shipIds: deck.api_ship.filter(id => id > 0),
          mission: deck.api_mission
        };
      });
    }
    if (apiData.api_ndock) {
      this.updateNdock(apiData.api_ndock);
    }
    if (apiData.api_kdock) {
      this.updateKdock(apiData.api_kdock);
    }
  },

  updateDeck(apiData: ApiDeck[]): void {
    if (!Array.isArray(apiData)) return;

    apiData.forEach(deck => {
      if (!deck || !Array.isArray(deck.api_ship)) return;
      const idx = deck.api_id - 1;
      this.decks[idx] = {
        id: deck.api_id,
        name: deck.api_name,
        shipIds: deck.api_ship.filter(id => id > 0),
        mission: deck.api_mission
      };
    });
  },

  updateDeckFromChange(params: URLSearchParams): void {
    const deckId = Number(params.get('api_id'));
    const shipIndex = Number(params.get('api_ship_idx'));
    const shipId = Number(params.get('api_ship_id'));
    const deck = this.decks[deckId - 1];
    if (!deck || !Number.isInteger(shipIndex)) return;

    if (shipId === -2) {
      // 旗艦以外を一括解除
      deck.shipIds = deck.shipIds.slice(0, 1);
      return;
    }

    if (shipId < 0) {
      deck.shipIds.splice(shipIndex, 1);
      return;
    }

    // 同一艦隊内の並び替えは、移動元を削除してから移動先を上書きすると
    // 移動先にいた艦が配列から消えてしまうため、2つの位置を直接交換する。
    const sameDeckIndex = deck.shipIds.indexOf(shipId);
    if (sameDeckIndex >= 0) {
      if (sameDeckIndex === shipIndex) return;

      if (shipIndex >= 0 && shipIndex < deck.shipIds.length) {
        [deck.shipIds[sameDeckIndex], deck.shipIds[shipIndex]] =
          [deck.shipIds[shipIndex], deck.shipIds[sameDeckIndex]];
        return;
      }

      // 末尾への移動にも対応する。
      deck.shipIds.splice(sameDeckIndex, 1);
      deck.shipIds.push(shipId);
      return;
    }

    // 別艦隊からの入れ替えでは、配属先の艦を移動元の位置へ戻す。
    const replacedShipId = deck.shipIds[shipIndex];
    let previousPosition: { deck: StoredDeck; index: number } | null = null;
    for (const otherDeck of this.decks) {
      if (otherDeck === deck) continue;
      const index = otherDeck.shipIds.indexOf(shipId);
      if (index >= 0) {
        previousPosition = { deck: otherDeck, index };
        otherDeck.shipIds.splice(index, 1);
      }
    }

    if (shipIndex < deck.shipIds.length) {
      deck.shipIds[shipIndex] = shipId;
    } else {
      deck.shipIds.push(shipId);
    }

    if (previousPosition && replacedShipId > 0) {
      previousPosition.deck.shipIds.splice(previousPosition.index, 0, replacedShipId);
    }
  },

  updateShipSlots(pathname: string, params: URLSearchParams, apiData: ApiSlotExchange | null | undefined): void {
    const removeItemFromAllShips = (itemId: number) => {
      if (itemId <= 0) return;
      Object.values(this.ships).forEach(ship => {
        if (Array.isArray(ship.slots)) {
          ship.slots = ship.slots.map(id => id === itemId ? -1 : id);
        }
        if (ship.slotEx === itemId) {
          ship.slotEx = -1;
        }
      });
    };

    if (pathname.includes('/api_req_kaisou/slotset_ex')) {
      const ship = this.ships[Number(params.get('api_id'))];
      const itemId = Number(params.get('api_item_id'));
      if (!ship) return;

      removeItemFromAllShips(itemId);
      ship.slotEx = itemId > 0 ? itemId : -1;
      return;
    }

    if (pathname.includes('/api_req_kaisou/unsetslot_all')) {
      const ship = this.ships[Number(params.get('api_id'))];
      if (ship && Array.isArray(ship.slots)) {
        ship.slots = ship.slots.map(() => -1);
      }
      return;
    }

    if (pathname.includes('/api_req_kaisou/slot_deprive')) {
      const unsetShip = this.ships[Number(params.get('api_unset_ship'))];
      const setShip = this.ships[Number(params.get('api_set_ship'))];
      const unsetIndex = Number(params.get('api_unset_idx'));
      const setIndex = Number(params.get('api_set_idx'));
      if (!unsetShip || !setShip || !Array.isArray(unsetShip.slots) || !Array.isArray(setShip.slots)) return;

      const movedItem = unsetShip.slots[unsetIndex] || -1;
      const replacedItem = setShip.slots[setIndex] || -1;
      unsetShip.slots[unsetIndex] = replacedItem;
      setShip.slots[setIndex] = movedItem;
      return;
    }

    if (pathname.includes('/api_req_kaisou/slot_exchange_index')) {
      const ship = this.ships[Number(params.get('api_id'))];
      if (!ship) return;

      // このAPIは変更後のスロット配列を返すため、レスポンスを正とする。
      if (apiData && Array.isArray(apiData.api_slot)) {
        ship.slots = apiData.api_slot;
        return;
      }

      const sourceIndex = Number(params.get('api_slot_idx'));
      const destinationIndex = Number(params.get('api_slot_idx_dest'));
      if (!Array.isArray(ship.slots) || !Number.isInteger(sourceIndex) || !Number.isInteger(destinationIndex)) return;
      [ship.slots[sourceIndex], ship.slots[destinationIndex]] =
        [ship.slots[destinationIndex], ship.slots[sourceIndex]];
      return;
    }

    if (pathname.includes('/api_req_kaisou/slotset')) {
      const ship = this.ships[Number(params.get('api_id'))];
      const slotIndex = Number(params.get('api_slot_idx'));
      const itemId = Number(params.get('api_item_id'));
      if (!ship || !Array.isArray(ship.slots) || !Number.isInteger(slotIndex)) return;

      removeItemFromAllShips(itemId);
      ship.slots[slotIndex] = itemId;
    }
  },

  updateSupply(apiData: ApiSupply | null | undefined): boolean {
    if (!apiData || !apiData.api_ship) return false;

    // 単艦補給と一括補給の両方を同じ形式で処理する。
    const suppliedShips = Array.isArray(apiData.api_ship)
      ? apiData.api_ship
      : [apiData.api_ship];
    let updated = false;

    suppliedShips.forEach(suppliedShip => {
      if (!suppliedShip) return;

      const ship = this.ships[Number(suppliedShip.api_id)];
      if (!ship || !Array.isArray(suppliedShip.api_onslot)) return;

      // 艦載機補充後の各スロット搭載数をレスポンスの値で置き換える。
      ship.onslot = [...suppliedShip.api_onslot];
      updated = true;
    });

    return updated;
  },

  completeRepair(params: URLSearchParams): void {
    const dockId = Number(params.get('api_ndock_id'));
    const dock = this.ndocks.find(d => d.id === dockId);
    // 入渠開始と同時に使用する場合はリクエストに艦娘IDが含まれる。
    // 入渠中に使用する場合はドック情報から対象艦を特定する。
    const requestedShipId = Number(params.get('api_ship_id'));
    const shipId = requestedShipId > 0 ? requestedShipId : (dock ? dock.shipId : 0);
    if (shipId <= 0) return;

    const ship = this.ships[shipId];
    if (ship) {
      ship.nowhp = ship.maxhp;
      // 入渠完了時、40未満のCondは40まで回復する。
      ship.cond = Math.max(ship.cond, 40);
    }

    if (dock) {
      dock.state = 0;
      dock.shipId = 0;
      dock.completeTime = 0;
    }
  },

  updateShip3(apiData: ApiShip[] | ApiShipData | null | undefined): void {
    if (!apiData) return;

    // ship2 は艦娘配列そのもの、ship3 と ship_deck はオブジェクト内に
    // 艦娘配列を持つため、いずれのレスポンス形式も扱う。
    const shipData = Array.isArray(apiData)
      ? apiData
      : apiData.api_ship_data || apiData.api_shipdata;
    if (Array.isArray(shipData)) {
      shipData.forEach(s => {
        this.ships[s.api_id] = {
          id: s.api_id,
          shipId: s.api_ship_id,
          lv: s.api_lv,
          nowhp: s.api_nowhp,
          maxhp: s.api_maxhp,
          cond: s.api_cond,
          slots: s.api_slot,
          slotEx: s.api_slot_ex || -1,
          onslot: s.api_onslot || [],
          karyoku: s.api_karyoku ? s.api_karyoku[0] : 0,
          raisou: s.api_raisou ? s.api_raisou[0] : 0,
          taiku: s.api_taiku ? s.api_taiku[0] : 0,
          soukou: s.api_soukou ? s.api_soukou[0] : 0,
          kaihi: s.api_kaihi ? s.api_kaihi[0] : 0,
          taisen: s.api_taisen ? s.api_taisen[0] : 0,
          sakuteki: s.api_sakuteki ? s.api_sakuteki[0] : 0,
          lucky: s.api_lucky ? s.api_lucky[0] : 0,
          soku: s.api_soku,
          leng: s.api_leng
        };
      });
    }

    if (!Array.isArray(apiData) && Array.isArray(apiData.api_deck_data)) {
      apiData.api_deck_data.forEach(deck => {
        const idx = deck.api_id - 1;
        this.decks[idx] = {
          id: deck.api_id,
          name: deck.api_name,
          shipIds: deck.api_ship.filter(id => id > 0),
          mission: deck.api_mission
        };
      });
    }
  },

  updateSlotItems(apiData: ApiSlotItem[] | ApiSlotItems | null | undefined, replace = true): void {
    const slotItemData = Array.isArray(apiData) ? apiData : apiData && apiData.api_slot_item;
    if (Array.isArray(slotItemData)) {
      // port/require_info/slot_item は全件スナップショットなので、廃棄済みの
      // 装備を残さないよう、既存一覧を破棄してサーバーの状態で置き換える。
      if (replace) this.slotItems = {};
      slotItemData.forEach(item => {
        this.slotItems[item.api_id] = {
          slotitemId: item.api_slotitem_id,
          level: item.api_level || 0,
          alv: item.api_alv || 0
        };
      });
    }
  },

  removeDestroyedSlotItems(params: URLSearchParams): void {
    const slotItemCount = Object.keys(this.slotItems).length;
    const rawIds = params.get('api_slotitem_ids') || params.get('api_slotitem_id') || '';
    rawIds.split(',').forEach(rawId => {
      const id = Number(rawId);
      if (Number.isFinite(id) && id > 0) delete this.slotItems[id];
    });
    if (this.recordCapacity) {
      this.recordCapacity.slotItemCount = Math.max(0,
        this.recordCapacity.slotItemCount - (slotItemCount - Object.keys(this.slotItems).length));
    }
  },

  removePowerupMaterials(params: URLSearchParams): void {
    this.removeDestroyedShips(new URLSearchParams({
      api_ship_id: params.get('api_id_items') || '',
      api_slot_dest_flag: params.get('api_slot_dest_flag') || '0'
    }));
  },

  removeDestroyedShips(params: URLSearchParams): void {
    const shipCount = Object.keys(this.ships).length;
    const slotItemCount = Object.keys(this.slotItems).length;
    const rawIds = params.get('api_ship_id') || '';
    const destroyedIds = rawIds.split(',')
      .map(Number)
      .filter(id => Number.isFinite(id) && id > 0);
    const destroyEquippedItems = Number(params.get('api_slot_dest_flag')) === 1;
    destroyedIds.forEach(id => {
      const ship = this.ships[id];
      if (destroyEquippedItems && ship) {
        [...(ship.slots || []), ship.slotEx].forEach(slotItemId => {
          if (Number.isFinite(slotItemId) && slotItemId > 0) delete this.slotItems[slotItemId];
        });
      }
      delete this.ships[id];
    });
    if (destroyedIds.length > 0) {
      const destroyedIdSet = new Set(destroyedIds);
      this.decks.forEach(deck => {
        deck.shipIds = deck.shipIds.filter(id => !destroyedIdSet.has(id));
      });
    }
    // record の集計値がある場合も、解体・素材消費の差分を即時反映する。
    if (this.recordCapacity) {
      this.recordCapacity.shipCount = Math.max(0,
        this.recordCapacity.shipCount - (shipCount - Object.keys(this.ships).length));
      this.recordCapacity.slotItemCount = Math.max(0,
        this.recordCapacity.slotItemCount - (slotItemCount - Object.keys(this.slotItems).length));
    }
  },

  updateNdock(apiData: ApiNdock[] | null | undefined): void {
    if (!apiData) return;
    this.ndocks = apiData.map(d => {
      return {
        id: d.api_id,
        state: d.api_state,
        shipId: d.api_ship_id,
        completeTime: d.api_complete_time
      };
    });
  },

  updateKdock(apiData: ApiKdock[] | null | undefined): void {
    if (!Array.isArray(apiData)) return;
    this.kdocks = apiData.map(d => ({
      id: d.api_id,
      state: d.api_state,
      createdShipId: d.api_created_ship_id || 0,
      completeTime: d.api_complete_time || 0
    }));
  },

  resetQuests(): void {
    this.quests = {};
    this.questPages = {};
  },

  updateQuestList(apiData: ApiQuestList | null | undefined, requestedPage: number | string | null = 1): void {
    if (!apiData || !Array.isArray(apiData.api_list)) return;

    const page = Number(apiData.api_disp_page) || Number(requestedPage) || 1;
    const previousIds = this.questPages[page] || [];

    // 同じページを再取得した際、解除・達成済みで消えた任務を除去する。
    previousIds.forEach(id => {
      delete this.quests[id];
    });

    const currentIds: number[] = [];
    apiData.api_list.forEach(quest => {
      if (!quest || typeof quest !== 'object') return;

      const id = Number(quest.api_no);
      if (!Number.isFinite(id)) return;
      currentIds.push(id);

      this.quests[id] = {
        id,
        name: quest.api_title || `任務 ${id}`,
        state: quest.api_state,
        progressFlag: quest.api_progress_flag || 0,
        completionFlag: apiData.api_c_list?.find(entry => Number(entry?.api_no) === id)?.api_c_flag
      };
    });

    this.questPages[page] = currentIds;
  },

  updateQuestFromAction(pathname: string, params: URLSearchParams): void {
    const questId = Number(params.get('api_quest_id'));
    if (!Number.isFinite(questId)) return;

    if (
      pathname.includes('/api_req_quest/clearitemget') ||
      pathname.includes('/api_req_quest/stop')
    ) {
      delete this.quests[questId];
      return;
    }

    if (pathname.includes('/api_req_quest/start') && this.quests[questId]) {
      this.quests[questId].state = 2;
    }
  },

  getSlotitemName(userSlotId: number): string {
    const userItem = this.slotItems[userSlotId];
    if (!userItem) return "未装備";
    const masterItem = this.slotitemsMaster[userItem.slotitemId];
    return masterItem ? masterItem.name : `装備 ID:${userItem.slotitemId}`;
  },

  getFormattedShipEquipment(shipId: number): { equipment: (EquipmentData | null)[]; expansionEquipment: EquipmentData | null } {
    const ship = this.ships[shipId];
    const master = this.shipsMaster[ship.shipId] || {} as Partial<StoreState['shipsMaster'][number]>;
    const formatSlotItem = (slotId: number, slotIndex: number, isExpansion = false): EquipmentData | null => {
          if (!Number.isFinite(slotId) || slotId <= 0) return null;
          const userItem = this.slotItems[slotId];
          const masterItem = userItem ? this.slotitemsMaster[userItem.slotitemId] : null;
          return {
            id: slotId,
            name: this.getSlotitemName(slotId),
            level: userItem ? userItem.level : 0,
            alv: userItem ? userItem.alv : 0,
            currentAircraft: !isExpansion && ship.onslot ? ship.onslot[slotIndex] : 0,
            maxAircraft: !isExpansion && master.maxeq ? master.maxeq[slotIndex] : 0,
            itemType: masterItem ? masterItem.type : 0,
            isAircraft: masterItem ? AIRCRAFT_ITEM_TYPES.has(masterItem.type) : false,
            tyku: masterItem ? (masterItem.tyku || 0) : 0,
            isExpansion
          };
        };

    return {
      equipment: (ship.slots || []).map((slotId, index) => formatSlotItem(slotId, index)),
      expansionEquipment: formatSlotItem(ship.slotEx, -1, true)
    };
  },

  getFormattedShips(): ShipInfoData[] {
    return Object.values(this.ships).map(ship => ({
      ...this.getFormattedShipEquipment(ship.id),
      id: ship.id,
      name: this.shipsMaster[ship.shipId]?.name || `艦娘 ID:${ship.shipId}`,
      shipType: this.shipsMaster[ship.shipId]?.type || 0,
      lv: ship.lv, maxhp: ship.maxhp, cond: ship.cond,
      karyoku: ship.karyoku, raisou: ship.raisou, taiku: ship.taiku,
      soukou: ship.soukou, kaihi: ship.kaihi, taisen: ship.taisen,
      sakuteki: ship.sakuteki, lucky: ship.lucky
    }));
  },

  getFirstFleetFlagshipName(): string | undefined {
    const flagshipId = this.decks.find(deck => deck?.id === 1)?.shipIds[0];
    const flagship = flagshipId === undefined ? undefined : this.ships[flagshipId];
    return flagship ? this.shipsMaster[flagship.shipId]?.name : undefined;
  },

  getFormattedFleets(): FleetData[] {
    return this.decks.map(deck => {
      const ships = deck.shipIds.map(id => {
        const ship = this.ships[id];
        if (!ship) return null;
        const master: Partial<StoreState["shipsMaster"][number]> = this.shipsMaster[ship.shipId] || {};

        const { equipment, expansionEquipment } = this.getFormattedShipEquipment(ship.id);
        const slotItems = [...equipment, expansionEquipment]
          .filter((item): item is EquipmentData => item !== null);

        return {
          id: ship.id,
          name: master.name || `艦娘 ID:${ship.shipId}`,
          lv: ship.lv,
          nowhp: ship.nowhp,
          maxhp: ship.maxhp,
          cond: ship.cond,
          karyoku: ship.karyoku,
          raisou: ship.raisou,
          taiku: ship.taiku,
          soukou: ship.soukou,
          kaihi: ship.kaihi,
          taisen: ship.taisen,
          sakuteki: ship.sakuteki,
          lucky: ship.lucky,
          soku: ship.soku,
          leng: ship.leng,
          slots: slotItems
        };
      }).filter((item): item is NonNullable<typeof item> => item !== null);

      const missionRaw = deck.mission || [0, 0, 0, 0];
      const missionName = this.missionsMaster[missionRaw[1]] || "";

      return {
        id: deck.id,
        name: deck.name,
        ships,
        mission: {
          status: missionRaw[0],
          missionId: missionRaw[1],
          completeTime: missionRaw[2],
          name: missionName
        }
      };
    });
  },

  getFormattedNdocks(): NdockData[] {
    return this.ndocks.map(d => {
      let shipName = "";
      if (d.shipId > 0) {
        const ship = this.ships[d.shipId];
        if (ship) {
          const master = this.shipsMaster[ship.shipId];
          shipName = master ? master.name : `艦娘 ID:${ship.shipId}`;
        } else {
          shipName = `艦娘 ID:${d.shipId}`;
        }
      }
      return {
        id: d.id,
        state: d.state,
        shipId: d.shipId,
        shipName: shipName,
        completeTime: d.completeTime
      };
    });
  },

  getFormattedKdocks(): KdockData[] {
    return this.kdocks.map(d => ({
      id: d.id,
      state: d.state,
      createdShipId: d.createdShipId,
      createdShipName: this.shipsMaster[d.createdShipId]?.name,
      completeTime: d.completeTime
    }));
  },

  getSanmaExpansionProgress(): QuestData['progress'] {
    const quest = this.quests[SANMA_EXPANSION_QUEST_ID];
    const equippedIds = new Set(Object.values(this.ships).flatMap(ship => [...ship.slots, ship.slotEx]));
    const unequipped = Object.entries(this.slotItems).filter(([id]) => !equippedIds.has(Number(id)));
    const hasShinden = unequipped.some(([, item]) => item.slotitemId === 546 && item.level >= 8);
    const hasShiden = unequipped.filter(([, item]) => item.slotitemId === 55).length >= 2;

    if (quest.progressFlag === 2 && hasShinden && hasShiden) {
      // 秋刀魚、新型航空兵装資材、工廠資源、開発資材の保有数を照合する。
      if (
        quest.completionFlag === 1 &&
        (this.useItems[68] ?? 0) >= 20 &&
        (this.useItems[77] ?? 0) >= 2 &&
        (this.useItems[104] ?? 0) >= 2 &&
        (this.materials[7] ?? 0) >= 60
      ) return 100;
      return 80;
    }
    return hasShinden && (quest.progressFlag === 1 || quest.progressFlag === 2) ? 50 : 0;
  },

  getFormattedQuests(): QuestData[] {
    return Object.values(this.quests)
      .filter(quest => quest.state >= 2)
      .map(quest => {
        let progress: QuestData['progress'] = 0;
        if (quest.state === 3) progress = 100;
        else if (quest.id === SANMA_EXPANSION_QUEST_ID && quest.state === 2) progress = this.getSanmaExpansionProgress();
        else if (quest.progressFlag === 2) progress = 80;
        else if (quest.progressFlag === 1) progress = 50;

        return {
          id: quest.id,
          name: quest.name,
          progress
        };
      })
      .sort((a, b) => a.id - b.id);
  }
};

export = kancolleStore;
