import { sameCameraView } from '../view/camera.js';
import { quantile } from './timing.js';

const LABELS = { cold: '冷样', warm: '暖样' };
const MAX_FRAMES = 240;

const GOOD = '成图';
const INCOMPLETE = '未成图';
const NOT_REUSED = '未复用';

function fullyDisplayed(frame) {
  return Boolean(frame) && frame.needed > 0
    && frame.visible === frame.needed
    && frame.pending === 0;
}

function stalled(frame) {
  return Boolean(frame) && frame.pending === 0 && frame.visible < frame.needed;
}

function noCoverage(frame) {
  return Boolean(frame) && frame.needed === 0;
}

function backendOf(sample) {
  return sample.backend ?? sample.requestedBackend ?? null;
}

function levelText(level) {
  return level === null || level === undefined ? '—' : level + ' px/u';
}

function summarize(elapsed, frames, drawn, displayed) {
  return {
    count: elapsed.length,
    totalMs: elapsed.reduce((sum, ms) => sum + ms, 0),
    workMedianMs: quantile(elapsed, 0.5),
    workP90Ms: quantile(elapsed, 0.9),
    newlyDrawn: drawn,
    displayed,
    frames
  };
}

export function frameSample(frame, trail) {
  if (!frame) {
    return null;
  }
  return {
    frame: frame.sequence,
    reason: frame.reason,
    drawing: frame.drawing,
    edition: frame.edition,
    backend: frame.backend,
    requestedBackend: frame.requestedBackend,
    level: frame.level,
    needed: frame.needed,
    displayed: frame.visible,
    queued: frame.pending,
    cache: frame.cache,
    canvasBytes: frame.stageBytes,
    camera: frame.camera,
    trail
  };
}

function trialSample(frame, parts) {
  return {
    ...frameSample(frame, {
      frames: parts.frames,
      summary: summarize(parts.elapsed, parts.frames, parts.drawn, frame.visible)
    }),
    station: parts.station ?? null,
    acquired: parts.acquired,
    status: parts.status,
    notes: parts.notes ?? [],
    createdAt: new Date().toISOString()
  };
}

function readableDelta(next, previous) {
  if (typeof next !== 'number' || typeof previous !== 'number') {
    return null;
  }
  return next - previous;
}

export function compareSamples(cold, warm) {
  if (!cold || !warm) {
    return { status: 'waiting', notes: ['分别记录冷样与暖样后可对照'] };
  }
  const notes = [];
  if (cold.drawing !== warm.drawing) {
    notes.push('两条记录来自不同纸样');
  }
  if (cold.edition !== warm.edition) {
    notes.push('换版：图版不同（R' + cold.edition + ' / R' + warm.edition + '）');
  }
  if (warm.frame === cold.frame) {
    notes.push('两条记录引用了同一帧');
  }
  if (backendOf(cold) !== backendOf(warm)) {
    notes.push('栅格后端不同（' + backendOf(cold) + ' / ' + backendOf(warm) + '）');
  }
  if (cold.level !== warm.level) {
    notes.push('换档：分辨率档不同（' + levelText(cold.level) + ' / ' + levelText(warm.level) + '）');
  } else if (!sameCameraView(cold.camera, warm.camera)) {
    notes.push('两次取样的工位或视野不同');
  }
  if (cold.status !== GOOD) {
    notes.push('冷样' + cold.status + reasonSuffix(cold));
  }
  if (warm.status !== GOOD) {
    notes.push('暖样' + warm.status + reasonSuffix(warm));
  }
  if (notes.length) {
    return { status: 'incompatible', notes: [...new Set(notes)] };
  }
  return {
    status: 'comparable',
    notes: ['可对照'],
    totalMs: readableDelta(warm.trail.summary.totalMs, cold.trail.summary.totalMs),
    medianMs: readableDelta(warm.trail.summary.workMedianMs, cold.trail.summary.workMedianMs),
    newTiles: readableDelta(warm.trail.summary.newlyDrawn, cold.trail.summary.newlyDrawn),
    retainedBytes: readableDelta(warm.cache.bytes, cold.cache.bytes)
  };
}

function reasonSuffix(sample) {
  return sample.notes?.length ? '（' + sample.notes.join('，') + '）' : '';
}

export class TrialBook {
  constructor() {
    this.slots = { cold: null, warm: null };
    this.savedFrame = null;
    this.active = null;
  }

  get pending() {
    return this.active?.kind ?? null;
  }

  record(kind, log) {
    const sample = frameSample(log.last, log.window());
    if (!sample) {
      return null;
    }
    if (kind === 'frame') {
      this.savedFrame = sample;
      return { sample, message: '已记录帧 #' + sample.frame };
    }
    return null;
  }

  beginCold(context) {
    this.active = {
      kind: 'cold',
      context,
      started: false,
      elapsed: [],
      frames: [],
      drawn: 0,
      last: null,
      condition: null
    };
    return { kind: 'cold', message: '冷样开始：已清空驻留，等待从空驻留补齐' };
  }

  beginWarm(context) {
    this.active = {
      kind: 'warm',
      context,
      elapsed: [],
      frames: [],
      drawn: 0,
      last: null,
      condition: null
    };
    return { kind: 'warm', message: '暖样开始：等待复用已有驻留图块补齐' };
  }

  cancel() {
    if (!this.active) {
      return null;
    }
    const kind = this.active.kind;
    this.active = null;
    return { kind, message: '已放弃' + LABELS[kind] + '取样' };
  }

  observe(frame) {
    const active = this.active;
    if (!active) {
      return null;
    }
    if (frame.drawing !== active.context.drawing || frame.edition !== active.context.edition) {
      return this.finishIncomplete(active, INCOMPLETE, '取样中纸样或图版已改变');
    }
    if (frame.sequence === active.frames.at(-1)) {
      return null;
    }
    active.last = frame;
    if (!active.condition) {
      active.condition = { level: frame.level, camera: frame.camera, backend: backendOf(frame) };
    } else if (frame.level !== active.condition.level) {
      return this.finishIncomplete(active, INCOMPLETE, '取样过程中换档，已丢弃');
    } else if (!sameCameraView(active.condition.camera, frame.camera)) {
      return this.finishIncomplete(active, INCOMPLETE, '取样过程中视野移动，已丢弃');
    } else if (backendOf(frame) !== active.condition.backend) {
      return this.finishIncomplete(active, INCOMPLETE, '取样过程中换栅格后端，已丢弃');
    }
    return active.kind === 'cold'
      ? this.coldFrame(active, frame)
      : this.warmFrame(active, frame);
  }

  coldFrame(active, frame) {
    if (!active.started) {
      if (noCoverage(frame)) {
        return this.finishIncomplete(active, INCOMPLETE, '当前视野没有可绘制的纸面图块');
      }
      if ((frame.resident?.count ?? 0) !== 0) {
        return this.finishIncomplete(active, INCOMPLETE, '冷样未从空驻留开始');
      }
      active.started = true;
    }
    active.frames.push(frame.sequence);
    active.elapsed.push(frame.workMs);
    active.drawn += frame.tiles.length;
    if (fullyDisplayed(frame) && active.drawn > 0) {
      return this.finish(active, frame, GOOD);
    }
    if (stalled(frame)) {
      return this.finishIncomplete(active, INCOMPLETE, '驻留容量不足，画面未能补齐');
    }
    if (active.frames.length >= MAX_FRAMES) {
      return this.finishIncomplete(active, INCOMPLETE, '补齐帧数过多');
    }
    return null;
  }

  warmFrame(active, frame) {
    if (noCoverage(frame)) {
      return this.finishIncomplete(active, INCOMPLETE, '当前视野没有可绘制的纸面图块');
    }
    const drawn = frame.tiles.length;
    if (drawn > 0) {
      active.frames.push(frame.sequence);
      active.elapsed.push(frame.workMs);
      active.drawn += drawn;
      return this.finishIncomplete(active, NOT_REUSED, active.frames.length === 1
        ? '当前视野的图块尚未驻留，暖样在绘制新图块'
        : '暖样仍在绘制新图块，未能只复用驻留');
    }
    if (fullyDisplayed(frame)) {
      active.frames.push(frame.sequence);
      active.elapsed.push(frame.workMs);
      return this.finish(active, frame, GOOD);
    }
    if (stalled(frame)) {
      return this.finishIncomplete(active, INCOMPLETE, '驻留容量不足，画面未能补齐');
    }
    active.frames.push(frame.sequence);
    active.elapsed.push(frame.workMs);
    if (active.frames.length >= MAX_FRAMES) {
      return this.finishIncomplete(active, INCOMPLETE, '补齐帧数过多');
    }
    return null;
  }

  finish(active, frame, status) {
    this.active = null;
    const sample = trialSample(frame, {
      elapsed: active.elapsed,
      frames: active.frames,
      drawn: active.drawn,
      acquired: true,
      status,
      station: active.context.station ?? null
    });
    this.slots[active.kind] = sample;
    return {
      kind: active.kind,
      sample,
      message: '已记录' + LABELS[active.kind] + ' #' + sample.frame
        + '（' + sample.trail.summary.count + ' 帧）'
    };
  }

  finishIncomplete(active, status, reason) {
    this.active = null;
    return this.rejected(active, active.last, status, reason);
  }

  rejected(active, frame, status, reason) {
    const sample = frame ? trialSample(frame, {
      elapsed: active.elapsed.length ? active.elapsed : [frame.workMs],
      frames: active.frames.length ? active.frames : [frame.sequence],
      drawn: active.drawn,
      acquired: false,
      status,
      station: active.context.station ?? null,
      notes: [reason]
    }) : null;
    if (sample) {
      this.slots[active.kind] = sample;
    }
    const head = active.kind === 'cold' ? '冷样' : '暖样';
    return {
      kind: active.kind,
      sample,
      rejected: reason,
      status,
      message: head + status + '：' + reason
    };
  }

  comparison() {
    return compareSamples(this.slots.cold, this.slots.warm);
  }

  packet() {
    return {
      format: 'raster-tile-press/frames-2',
      savedFrame: this.savedFrame,
      trials: { ...this.slots },
      comparison: this.comparison()
    };
  }
}
