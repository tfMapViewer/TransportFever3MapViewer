import { terrainAxes, type TerrainInference } from '../shared/terrain-inference.ts';
import { ui } from './site-language.ts';

export interface TerrainEstimateAxis {
  label: string;
  level: number;
}

export interface TerrainEstimateGroup {
  label?: string;
  tuples: string[];
  copyLine: string;
}

export interface TerrainEstimateView {
  status: TerrainInference['status'] | 'missing';
  title: string;
  badge: string;
  note: string;
  summary: string;
  axes: string;
  singleAxes?: TerrainEstimateAxis[];
  groups: TerrainEstimateGroup[];
  totalCandidates: number;
  copyLines: string[];
}

export function describeTerrainEstimate(result: TerrainInference | undefined, pending = false): TerrainEstimateView {
  const title = ui('地形设置（推测）', 'Terrain settings (estimated)');
  const badge = ui('推测', 'Estimated');
  const note = ui('根据地图数据推测，不一定能完全还原原始设置。', 'Inferred from map data. The original settings may not be fully recoverable.');
  const status: TerrainEstimateView['status'] = result ? result.status : 'missing';

  if (result && 'groups' in result) {
    const labels = {
      ocean: ui('海洋', 'Ocean'),
      oceans: ui('海洋', 'Oceans'),
      lakes: ui('湖泊', 'Lakes'),
      water: ui('水体', 'Water'),
      mountains: ui('山地', 'Mountains'),
      swamps: ui('沼泽', 'Swamps'),
      islands: ui('岛屿', 'Islands'),
    };
    const axisNames = terrainAxes[result.climate].map(k => labels[k]);
    const axes = axisNames.join(' / ');
    const totalCandidates = result.groups.reduce((sum, group) => sum + group.length, 0);
    const groups: TerrainEstimateGroup[] = result.groups.map((group, index) => {
      const tuples = group.map(levels => levels.join(' / '));
      const joined = tuples.join(ui('；', '; '));
      const label = result.groups.length > 1 ? ui(`组 ${index + 1}`, `Group ${index + 1}`) : undefined;
      const copyLine = label ? `${label}${ui('：', ': ')}${joined}` : joined;
      return { label, tuples, copyLine };
    });

    if (result.status === 'oneCandidate') {
      const tuple = result.groups[0][0];
      const summary = ui('唯一匹配的候选组合', 'One matching candidate');
      const singleAxes: TerrainEstimateAxis[] = [
        { label: axisNames[0], level: tuple[0] },
        { label: axisNames[1], level: tuple[1] },
        { label: axisNames[2], level: tuple[2] },
      ];
      return {
        status,
        title,
        badge,
        note,
        summary,
        axes,
        singleAxes,
        groups,
        totalCandidates,
        copyLines: [title, note, summary, `${axes}${ui('：', ': ')}${groups[0].copyLine}`],
      };
    }

    const summary = result.status === 'equivalentTerrain'
      ? ui(`${totalCandidates} 组设置可产生等价地形`, `${totalCandidates} settings can produce equivalent terrain`)
      : ui(`${result.groups.length} 个可能地形组（共 ${totalCandidates} 组候选）`, `${result.groups.length} possible terrain groups (${totalCandidates} candidates)`);
    return {
      status,
      title,
      badge,
      note,
      summary,
      axes,
      groups,
      totalCandidates,
      copyLines: [title, note, summary, axes, ...groups.map(group => group.copyLine)],
    };
  }

  const summary = !result
    ? pending
      ? ui('正在后台推测地形设置。现在发布将跳过这项结果。', 'Estimating terrain settings in the background. Publish now to skip this estimate.')
      : ui('这张地图未保存地形推测结果。', 'No terrain estimate was saved for this map.')
    : result.status === 'noCandidate'
      ? ui('没有匹配的候选组合。', 'No matching configuration was found.')
      : result.status === 'unsupported'
        ? ui('此地图的格式、生成器或尺寸暂不支持推测。', 'This map format, generator, or size is not supported.')
        : ui('缺少可用的地形数据或推测未完成。', 'Terrain data was unavailable or the estimate could not be completed.');
  return {
    status,
    title,
    badge,
    note,
    summary,
    axes: '',
    groups: [],
    totalCandidates: 0,
    copyLines: [title, note, summary],
  };
}
