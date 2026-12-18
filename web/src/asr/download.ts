// 모델 저장 공간을 쓸 수 없는 경우에도 이번 인식은 계속한다.
async function storage() {
  try {
    return await globalThis.caches.open('cardinal-speech-v1');
  } catch {
    return undefined;
  }
}

// 저장 공간이 충분해도 브라우저가 수백 MB짜리 단일 항목을 거부할 수 있다.
// 조각 주소는 Cache Storage 키로만 사용하고, 다운로드는 원래 주소로 한다.
const PART = 32 * 1024 * 1024;
const partKey = (url: string, offset: number) => url + '?cardinal-offset=' + offset;

async function cached(cache: Cache, key: string, size: number) {
  const hit = await cache.match(key).catch(() => undefined);
  if (!hit) return;
  const buffer = await hit.arrayBuffer().catch(() => null);
  if (buffer?.byteLength === size) return new Uint8Array(buffer);
  await cache.delete(key).catch(() => {});
}

// Response(Uint8Array)는 통째로 복사하므로 1 MiB씩 넘긴다.
function asResponse(bytes: Uint8Array) {
  let offset = 0;
  return new Response(new ReadableStream<Uint8Array>({
    pull(controller) {
      const chunk = bytes.subarray(offset, offset + 1024 * 1024);
      controller.enqueue(chunk);
      offset += chunk.length;
      if (offset === bytes.length) controller.close();
    },
  }));
}

const STALL_MS = 45_000;

async function fetchInto(url: string, bytes: Uint8Array, offset: number, progress: (bytes: number) => void) {
  // 고정된 리비전의 단일 파일. 연결이 끊기면 한 번 이어받고 Range를 무시하면 처음부터 덮어쓴다.
  let last = 0;
  for (let attempt = 0; ; attempt++) {
    const abort = new AbortController();
    let retry = attempt === 0;
    let timer = setTimeout(() => abort.abort(), STALL_MS);
    try {
      const res = await fetch(url, {
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        headers: offset ? { Range: 'bytes=' + offset + '-' } : undefined,
        signal: abort.signal,
      });
      if (!res.ok || !res.body) {
        if (offset && res.status === 416) offset = 0;
        else retry &&= res.status >= 500 || res.status === 408;
        throw new Error('모델 다운로드 실패 (HTTP ' + res.status + ')');
      }
      if (res.status !== 206) offset = 0;
      const reader = res.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (offset + value.length > bytes.length) {
          retry = false;
          throw new Error('모델 파일 크기 오류');
        }
        bytes.set(value, offset);
        offset += value.length;
        if (performance.now() - last >= 100) {
          clearTimeout(timer);
          timer = setTimeout(() => abort.abort(), STALL_MS);
          last = performance.now();
          progress(offset);
        }
      }
      if (offset !== bytes.length) throw new Error('모델 다운로드가 중단됨');
      return;
    } catch (e) {
      if (!retry) {
        if (abort.signal.aborted) throw new Error('모델 다운로드 시간 초과 · 연결을 확인한 뒤 다시 시도하세요.');
        throw e;
      }
    } finally {
      clearTimeout(timer);
      abort.abort();
    }
  }
}

export async function download(url: string, size: number, progress: (bytes: number) => void, onTemporary?: () => void) {
  const cache = await storage();
  const whole = cache && await cached(cache, url, size);
  if (whole) return whole;

  const bytes = new Uint8Array(size);
  let offset = 0;
  if (cache && size > PART) {
    // 공간 부족 등으로 일부만 저장됐으면 남은 부분부터 요청한다.
    while (offset < size) {
      const part = await cached(cache, partKey(url, offset), Math.min(PART, size - offset));
      if (!part) break;
      bytes.set(part, offset);
      offset += part.length;
      progress(offset);
    }
    if (offset === size) return bytes;
  }
  await fetchInto(url, bytes, offset, progress);
  if (!cache) onTemporary?.();
  else {
    try {
      for (let start = offset; start < size; start += PART) {
        const key = size > PART ? partKey(url, start) : url;
        await cache.put(key, asResponse(bytes.subarray(start, start + PART)));
      }
    } catch {
      onTemporary?.();
    }
  }
  return bytes;
}
