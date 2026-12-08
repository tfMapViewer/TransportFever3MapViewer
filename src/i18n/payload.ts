const messages: Record<string, string> = {
  "地图数据损坏": "Map data is corrupt.",
  "查看器暂不支持这张分享地图。": "This shared map format is not supported yet.",
  "地图水深数据长度不符": "Water depth data has an invalid length.",
  "不是有效的地图数据": "Invalid map data.",
  "存档校验信息无效，请重新选择原始存档。": "Invalid save fingerprint. Choose the original save again.",
  "地图数据长度不符": "Map data has an invalid length.",
  "地图岸线数据损坏": "Shoreline data is corrupt.",
  "城市建筑数据损坏": "City building data is corrupt.",
  "地图桥隧数据损坏": "Bridge or tunnel data is corrupt.",
  "地图桥隧节点损坏": "Bridge or tunnel nodes are corrupt.",
  "道路节点数据损坏": "Road nodes are corrupt.",
  "地图道口数据损坏": "Level crossing data is corrupt.",
  "地图资源包信息损坏": "Map resource package data is corrupt.",
  "地形推测数据损坏": "Terrain estimate data is corrupt.",
  "地图生成设置数据损坏": "Map generation settings are corrupt.",
  "地图设施标识损坏": "Facility identifiers are corrupt.",
  "地图模型数据损坏": "Map model data is corrupt.",
  "车站覆盖范围数据损坏": "Station catchment data is corrupt.",
  "车站货运能力数据损坏": "Station cargo capability data is corrupt.",
  "路边站牌数据损坏": "Roadside stop data is corrupt.",
  "路边站牌覆盖范围数据损坏": "Roadside stop catchment data is corrupt.",
  "地图地块数据损坏": "Map plot data is corrupt.",
  "线路缓存版本无效": "Invalid route cache version.",
  "地图线路数据损坏": "Route line data is corrupt.",
  "地图路网数据损坏": "Routing network data is corrupt."
};

export function payloadErrorText(message: string, english: boolean): string {
  return english && Object.hasOwn(messages, message) ? messages[message] : message;
}
