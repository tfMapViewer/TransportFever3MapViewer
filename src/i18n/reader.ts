const messages: Record<string, string> = {
  "存档解压后超过读取上限": "The decompressed save exceeds the size limit.",
  "文件太小，不是《狂热运输3》存档": "This file is too small to be a Transport Fever 3 save.",
  "请选择有效的《狂热运输3》存档（.sav）。": "Choose a valid Transport Fever 3 save (.sav).",
  "读取期间存档已改变，请重新选择文件。": "The save changed while it was being read. Choose the file again.",
  "无法解压存档，文件可能已损坏或不完整。": "Could not decompress the save. It may be damaged or incomplete.",
  "存档较大，正在继续解压…": "Large save. Decompression is still in progress…",
  "解压后的数据不是《狂热运输3》存档": "The decompressed file is not a Transport Fever 3 save.",
  "查看器暂不支持这份存档，请选择其他存档。": "This save format is not supported yet. Choose another save.",
  "正在根据地图数据推测地形设置": "Estimating terrain settings from map data",
  "正在读取地形": "Reading terrain",
  "无法读取地图地形，存档可能已损坏": "Could not read the terrain. The save may be damaged.",
  "正在读取轨道和道路": "Reading tracks and roads",
  "正在识别车站、机场和产业": "Identifying stations, airports, and industries",
  "正在读取城市和名称": "Reading cities and names",
  "正在读取建筑": "Reading buildings",
  "未能读取城市和设施名称": "Could not read city and facility names.",
  "正在定位城市": "Locating cities",
  "正在匹配设施名称": "Matching facility names",
  "未能匹配设施名称，设施以类型标注": "Facilities are labeled by type because their names could not be matched.",
  "未能从存档读取城市位置": "Could not read city locations.",
  "建筑将以简化图形显示": "Buildings will use simplified shapes.",
  "正在准备地图预览": "Preparing map preview",
  "正在读取地块": "Reading plots",
  "正在检查存档包": "Checking save archive",
  "压缩包里没有 .sav 存档。请选择包含存档的 ZIP 文件。": "No .sav files found. Choose a ZIP containing a save.",
  "无法打开所选存档，文件可能已加密。": "Could not open the selected save. It may be encrypted.",
  "所选存档超过 2 GiB。": "The selected save exceeds 2 GiB.",
  "正在解压所选存档": "Extracting selected save",
  "存档包的文件大小不符。": "The file size differs from the archive entry.",
  "存档包内容不完整。": "The archive is incomplete.",
  "压缩包内的存档未通过完整性校验。请重新获取压缩包，或选择完整的 .sav 文件。": "The save failed the integrity check. Download the archive again or choose a complete .sav file.",
  "无法解压 ZIP 存档包，文件可能损坏或压缩格式不受支持。": "Could not extract the ZIP. It may be damaged or use an unsupported compression method.",
  "临时存储写入失败，空间可能不足。请释放磁盘空间，再用桌面浏览器的普通窗口重试。": "Could not write temporary data. Free up disk space and try again in a regular desktop browser window.",
  "临时存储读取失败。请用桌面浏览器的普通窗口重新打开原存档。": "Could not read temporary data. Reopen the original save in a regular desktop browser window.",
  "解压后超过 2 GiB，当前环境无法使用大存档临时存储。请在桌面浏览器的普通 HTTPS 窗口重试。": "The save exceeds 2 GiB after decompression and temporary storage is unavailable. Try a regular desktop browser window over HTTPS.",
  "浏览器内存不足，请关闭其他标签页后重试": "Browser memory is low. Close other tabs and try again.",
  "无法打开这份存档，请重试。": "Could not open this save. Try again.",
  "临时存储不可用。请用桌面浏览器的普通 HTTPS 窗口重试。": "Temporary storage is unavailable. Try a regular desktop browser window over HTTPS.",
  "正在保存本地预览": "Saving local preview"
};

// Old previews and shared maps store parser warnings as text.
export function englishReaderMessage(message: string): string {
  const percent = /^正在解压 (\d+%)$/.exec(message);
  if (percent) return 'Decompressing ' + percent[1];
  const city = /^未能确定城市“([\s\S]*)”的位置，已跳过标注$/.exec(message);
  if (city) return 'Could not locate “' + city[1] + '”. Its marker was skipped.';
  return Object.hasOwn(messages, message) ? messages[message] : message;
}
