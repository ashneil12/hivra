import { metadata as homeMetadata } from '../page';
import { metadata as downloadMetadata } from '../download/page';
import { metadata as roadmapMetadata } from '../roadmap/page';
import { metadata as featuresIndexMetadata } from '../features/page';
import { buildBlogArticleMetadata } from '@/lib/blog/metadata';
import { generateMetadata as generateFeatureMetadata } from '../features/[slug]/page';

function getObject(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object') return null;
  return value as Record<string, unknown>;
}

function getOpenGraphValue(metadataValue: unknown, key: string): unknown {
  return getObject(metadataValue)?.[key];
}

function getTwitterValue(metadataValue: unknown, key: string): unknown {
  return getObject(metadataValue)?.[key];
}

describe('route Open Graph metadata', () => {
  it('words the homepage description for non-brand agent hosting intent, with no keep-running claim and no token', () => {
    expect(homeMetadata.description).toBe(
      'Run Claude Code, Codex, Hermes and OpenClaw on dedicated cloud computers. Bring your own AI key. Hivra Cloud from $9.99/month, or use your own server.',
    );
    expect(String(homeMetadata.description).length).toBeLessThanOrEqual(160);
    expect(String(homeMetadata.description)).not.toMatch(/keep(?:s)? (?:them )?running|\$HIVRA|\$HermesOS|launching now|preview/i);
    expect(getTwitterValue(homeMetadata.twitter, 'description')).toBe(homeMetadata.description);
    expect(getOpenGraphValue(homeMetadata.openGraph, 'description')).toBe(homeMetadata.description);
  });

  it('keeps the Hermes OS brand bridge on the homepage title within 60 chars so SERPs do not truncate it', () => {
    // ~75% of hivra.cloud's Search Console clicks (Jun-Sep 2026) were "hermes os" searches.
    // The title is written finished (absoluteTitle), so the layout does not add " | Hivra" after it.
    const title = (homeMetadata.title as { absolute: string }).absolute;
    expect(title).toBe('Hermes OS is now Hivra | Cloud computers for your AI agents');
    expect(title.length).toBeLessThanOrEqual(60);
    expect(title).toMatch(/^Hermes OS is now Hivra \| /);
    expect(getOpenGraphValue(homeMetadata.openGraph, 'title')).toBe(title);
    expect(getTwitterValue(homeMetadata.twitter, 'title')).toBe(title);
  });

  it('gives /download its own title and description, not the site defaults', () => {
    expect(downloadMetadata.title).toEqual({ absolute: 'Download Hivra | Desktop Availability' });
    expect(getOpenGraphValue(downloadMetadata.openGraph, 'title')).toBe('Download Hivra | Desktop Availability');
    expect(getTwitterValue(downloadMetadata.twitter, 'title')).toBe('Download Hivra | Desktop Availability');
    expect(downloadMetadata.description).toBe('Find Hivra desktop downloads, system requirements, and browser access.');
  });

  it('keeps the shared website Open Graph defaults on every static route that overrides openGraph metadata', () => {
    // The homepage now carries its own branded dynamic OG card (#public-og-images),
    // so it is asserted separately below — these routes still use the shared default.
    for (const pageMetadata of [
      roadmapMetadata,
      featuresIndexMetadata,
    ]) {
      expect(getOpenGraphValue(pageMetadata.openGraph, 'type')).toBe('website');
      expect(getOpenGraphValue(pageMetadata.openGraph, 'siteName')).toBe('Hivra');
      expect(getOpenGraphValue(pageMetadata.openGraph, 'locale')).toBe('en_US');
      expect(getTwitterValue(pageMetadata.twitter, 'card')).toBe('summary_large_image');
      expect(getTwitterValue(pageMetadata.twitter, 'images')).toContain('https://hivra.cloud/opengraph-image');
    }
  });

  it('wires the branded dynamic OG card into the homepage Open Graph metadata (#public-og-images)', () => {
    // Homepage keeps the shared website OG shape...
    expect(getOpenGraphValue(homeMetadata.openGraph, 'type')).toBe('website');
    expect(getOpenGraphValue(homeMetadata.openGraph, 'siteName')).toBe('Hivra');
    expect(getOpenGraphValue(homeMetadata.openGraph, 'locale')).toBe('en_US');
    expect(getTwitterValue(homeMetadata.twitter, 'card')).toBe('summary_large_image');
    // ...and its social image uses the same generated /opengraph-image default.
    expect(getTwitterValue(homeMetadata.twitter, 'images')).toContain(
      'https://hivra.cloud/opengraph-image'
    );
  });

  it('keeps the shared website Open Graph defaults on generated feature route metadata', async () => {
    const featureMetadata = await generateFeatureMetadata({
      params: Promise.resolve({ slug: 'persistent-memory' }),
    });

    expect(getOpenGraphValue(featureMetadata.openGraph, 'type')).toBe('website');
    expect(getOpenGraphValue(featureMetadata.openGraph, 'siteName')).toBe('Hivra');
    expect(getOpenGraphValue(featureMetadata.openGraph, 'url')).toBe('https://hivra.cloud/features/persistent-memory');
    expect(getTwitterValue(featureMetadata.twitter, 'images')).toContain('https://hivra.cloud/opengraph-image');
  });

  it('keeps the article Open Graph shape and points blog articles at their own generated card', async () => {
    const articleMetadata = buildBlogArticleMetadata('what-is-hermes-agent');

    expect(getOpenGraphValue(articleMetadata.openGraph, 'type')).toBe('article');
    expect(getOpenGraphValue(articleMetadata.openGraph, 'siteName')).toBe('Hivra');
    expect(getOpenGraphValue(articleMetadata.openGraph, 'locale')).toBe('en_US');
    expect(getOpenGraphValue(articleMetadata.openGraph, 'url')).toBe('https://hivra.cloud/blog/what-is-hermes-agent');
    expect(getTwitterValue(articleMetadata.twitter, 'card')).toBe('summary_large_image');
    expect(getTwitterValue(articleMetadata.twitter, 'images')).toEqual(['https://hivra.cloud/blog/what-is-hermes-agent/opengraph-image']);
  });
});
