import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, resolve } from 'node:path';

import { readConfigSafe } from '../config.js';
import { listPosts, loadPost, postPath } from '../content/load.js';
import { AppError } from '../errors.js';
import { heading, info, ok, warn } from '../log.js';
import { checkPublicMedia } from '../media/check.js';
import { repoRelativePath, resolveMediaUrl } from '../media/github-url.js';
import { assetsDir, repoRoot } from '../paths.js';
import type { CommandContext } from './util.js';
import { flag, option, requirePositional } from './util.js';

export const DEFAULT_COVER_SECONDS = 1.5;

function findLocalVideo(slug: string, media: string[]): string | undefined {
  const candidates = [resolve(repoRoot, 'content', 'reels', `${slug}.mp4`)];
  for (const url of media) {
    try {
      candidates.push(resolve(repoRoot, 'content', 'reels', basename(new URL(url).pathname)));
    } catch {
      // URL invalida: as regras ja apontam isso antes de publicar
    }
  }
  return candidates.find((file) => existsSync(file));
}

function extractFrame(input: string, output: string, atSeconds: number): void {
  const result = spawnSync(
    'ffmpeg',
    [
      '-v', 'error',
      '-y',
      '-ss', String(atSeconds),
      '-i', input,
      '-frames:v', '1',
      '-vf', 'scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920',
      '-q:v', '2',
      output,
    ],
    { encoding: 'utf8' },
  );

  if (result.error) {
    throw new AppError('ffmpeg nao encontrado.', {
      hint: 'Instale o FFmpeg para extrair a capa do reel.',
    });
  }
  if (result.status !== 0 || !existsSync(output)) {
    throw new AppError(`Falha ao extrair o frame: ${(result.stderr ?? '').trim()}`, {
      hint: 'Confira o video e o instante escolhido (--at em segundos).',
    });
  }
}

async function coverOne(slug: string, atSeconds: number, check: boolean): Promise<void> {
  const post = await loadPost(slug);
  if (post.type !== 'reels') {
    throw new AppError(`"${slug}" nao e um reel.`, {
      hint: 'cover/thumb_offset so se aplicam a posts do tipo reels.',
    });
  }

  const local = findLocalVideo(post.slug, post.media ?? []);
  const remote = (post.media ?? [])[0];
  const input = local ?? remote;
  if (!input) {
    throw new AppError(`Video nao encontrado para ${slug}.`, {
      hint: 'Salve o video em content/reels/<slug>.mp4 ou defina media[0].',
    });
  }

  const dir = resolve(assetsDir, 'covers');
  await mkdir(dir, { recursive: true });
  const file = resolve(dir, `${slug}.jpg`);

  heading(`Capa de ${slug}`);
  info(`fonte: ${local ? repoRelativePath(local) : remote}`);
  extractFrame(input, file, atSeconds);
  ok(`frame em ${atSeconds}s: ${repoRelativePath(file)}`);

  const config = readConfigSafe();
  const url = resolveMediaUrl(file, config?.mediaBaseUrl);
  if (!url) {
    throw new AppError('Nao foi possivel montar a URL publica da capa.', {
      hint: 'Configure IG_MEDIA_BASE_URL no .env ou o remote origin do GitHub.',
    });
  }
  info(url);

  // Grava direto no JSON para preservar campos que o schema nao conhece
  // (duration_seconds, slides[].index, sources...), que savePost descartaria.
  const postFile = postPath(slug);
  const raw = JSON.parse(await readFile(postFile, 'utf8')) as Record<string, unknown>;
  raw.cover = url;
  await writeFile(postFile, `${JSON.stringify(raw, null, 2)}\n`, 'utf8');
  ok('Post atualizado com "cover" (tem prioridade sobre thumb_offset).');

  if (check) {
    const result = await checkPublicMedia(url, { expect: 'image' });
    for (const warning of result.warnings) warn(warning);
    if (!result.ok) throw new AppError(`Capa indisponivel: ${result.problems.join(' ')}`);
  }
}

export async function run(ctx: CommandContext): Promise<number> {
  const atSeconds = Number(option(ctx, 'at') ?? DEFAULT_COVER_SECONDS);
  if (!Number.isFinite(atSeconds) || atSeconds < 0) {
    throw new AppError('--at deve ser um numero de segundos (ex.: 1.5).');
  }

  const check = flag(ctx, 'check');
  const force = flag(ctx, 'force');

  if (flag(ctx, 'all')) {
    const reels = (await listPosts()).filter((post) => post.type === 'reels');
    const pending = reels.filter((post) => force || !post.cover);
    if (pending.length === 0) {
      info('Todos os reels ja tem capa (use --force para refazer).');
      return 0;
    }
    for (const post of pending) {
      await coverOne(post.slug, atSeconds, check);
    }
    return 0;
  }

  const slug = requirePositional(ctx, 1, 'o slug do reel');
  const post = await loadPost(slug);
  if (post.cover && !force) {
    warn(`${slug} ja tem capa (${post.cover}); use --force para refazer.`);
    return 0;
  }
  await coverOne(slug, atSeconds, check);
  return 0;
}
