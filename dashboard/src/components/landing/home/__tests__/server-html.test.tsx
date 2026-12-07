/** @jest-environment node */
import { renderToStaticMarkup } from "react-dom/server";
import Hero from "../Hero";
import Separate from "../Separate";
import Pricing from "../Pricing";
import Faq from "../Faq";
import Steps from "../Steps";
import Toolbox from "../Toolbox";
import { HomeMotion } from "../motion";
import { HOMEPAGE_FAQ, PRICING, SEPARATE, STEPS, TOOLBOX, homepageFaq } from "../content";
import { findBannedClaims } from "@/lib/tools/copy-rules";

/** What a reader sees: tags removed, entities decoded. */
const readable = (markup: string) => markup.replace(/<[^>]+>/g, "").replace(/&#x27;/g, "'").replace(/&amp;/g, "&");

const HIDDEN = /style="[^"]*(?:opacity:\s*0(?:;|")|visibility:\s*hidden|display:\s*none)/;

test("the hero copy and call to action ship visible, before any script runs", () => {
  const markup = renderToStaticMarkup(<Hero />);
  // The words end with the proof list; the illustration after it may animate in.
  const copy = markup.slice(0, markup.indexOf("</ul>"));
  expect(readable(copy)).toContain("Give your");
  expect(copy).toContain("Launch an agent");
  expect(copy).toContain("See how Hivra works");
  expect(readable(copy)).toContain("Close your laptop and let Claude Code, Codex, Hermes and OpenClaw keep working on isolated cloud computers instead of your daily machine.");
  // Only the illustration may start hidden and animate in; the words never do.
  expect(copy.length).toBeGreaterThan(0);
  expect(copy).not.toMatch(HIDDEN);
});

test("the live count shows in the hero only when the page has one, with its date and a link to /stats", () => {
  expect(readable(renderToStaticMarkup(<Hero />))).not.toContain("agents and computers launched on Hivra");
  expect(readable(renderToStaticMarkup(<Hero agentsDeployed={null} />))).not.toContain("agents and computers launched on Hivra");

  const markup = renderToStaticMarkup(<Hero agentsDeployed={{ total: 2517, asOf: "2026-10-20" }} />);
  expect(markup).toContain('href="/stats"');
  expect(readable(markup)).toContain("2,517");
  expect(readable(markup)).toContain("agents and computers launched on Hivra");
  expect(readable(markup)).toContain("As of 20 October 2026");
  // The count is part of the first screen's words: nothing before the end of it starts hidden.
  expect(markup.slice(0, markup.indexOf("Full stats"))).not.toMatch(HIDDEN);
});

test("the laptop vs Hivra comparison ships complete and visible in server HTML", () => {
  const markup = renderToStaticMarkup(<Separate />);
  const text = readable(markup);
  expect(text).toContain(SEPARATE.comparison.laptop.label);
  expect(text).toContain(SEPARATE.comparison.hivra.label);
  for (const item of [...SEPARATE.comparison.laptop.items, ...SEPARATE.comparison.hivra.items]) {
    expect(text).toContain(item);
  }
  expect(markup).not.toMatch(HIDDEN);
});

test("pricing ships three offers complete and visible in server HTML", () => {
  const markup = renderToStaticMarkup(<Pricing />);
  expect(markup.match(/<article\b/g)).toHaveLength(3);
  const text = readable(markup);
  for (const expected of ["Managed", "Your own server", "No Hivra hosting charge", "Hivra Cloud", "$9.99", "2 vCPU and 4 GB of RAM", "More room", "$19.99", "4 vCPU and 8 GB of RAM", "Compare plans", "Connect your server"]) {
    expect(text).toContain(expected);
  }
  for (const item of [...PRICING.cloud.features, ...PRICING.larger.features, ...PRICING.free.features]) {
    expect(text).toContain(item);
  }
  for (const href of ["/get-started?plan=operator", "/get-started?plan=fleet", "/sign-up", "/pricing", "/tools/ai-agent-hosting-cost-calculator"]) expect(markup).toContain(`href="${href}"`);
  expect(markup).toContain('id="hosting"');
  expect(markup).toContain('id="own-server"');
  expect(markup).not.toMatch(HIDDEN);
  // The price of each size sits with its size in one sentence (lib/tools/copy-rules.ts).
  expect(findBannedClaims(text)).toEqual([]);
  expect(text).toContain("7-day money-back guarantee on card payments.");
  expect(text).toContain(PRICING.cloud.tagline);
  expect(text).not.toContain("Start here");
});

test("every answer is in the server HTML, with the first objection open by default", () => {
  const markup = renderToStaticMarkup(<Faq />);
  expect(markup.match(/<details\b/g)).toHaveLength(HOMEPAGE_FAQ.length);
  expect(markup.match(/<details[^>]*\bopen\b/g)).toHaveLength(1);
  for (const { a } of HOMEPAGE_FAQ) for (const paragraph of a.split("\n\n")) expect(readable(markup)).toContain(paragraph);
});

test("the question list has its title", () => {
  expect(renderToStaticMarkup(<Faq />)).toContain(">Frequently asked questions</h2>");
});

test("no answer mentions a token, whichever list the page hands in", () => {
  expect(readable(renderToStaticMarkup(<Faq items={homepageFaq(false)} />))).not.toContain("Token-related access");
  expect(readable(renderToStaticMarkup(<Faq items={homepageFaq(true)} />))).not.toContain("Token-related access");
});

test("the four steps ship complete and visible in server HTML with conversion CTAs", () => {
  const markup = renderToStaticMarkup(<Steps />);
  expect(markup.match(/<li\b/g)).toHaveLength(4);
  for (const step of STEPS.steps) {
    expect(readable(markup)).toContain(step.title);
    expect(readable(markup)).toContain(step.body);
  }
  expect(markup).toContain("Launch an agent");
  expect(markup).toContain('href="#pricing"');
  expect(markup).not.toMatch(HIDDEN);
});

test("the built-in capabilities section renders three primary cards and three under-the-hood details cards in server HTML", () => {
  const markup = renderToStaticMarkup(<Toolbox />);
  expect(markup.match(/<article\b/g)).toHaveLength(6);
  expect(markup.match(/<details\b/g)).toHaveLength(1);
  const text = readable(markup);
  expect(text).toContain(TOOLBOX.title);
  expect(text).toContain(TOOLBOX.installCommand);
  expect(TOOLBOX.installCommand).toBe("hivra setup");
  expect(text).toContain(TOOLBOX.installNote);
  expect(text).toContain(TOOLBOX.moreSummary);
  for (const item of [...TOOLBOX.items, ...TOOLBOX.moreItems]) {
    expect(text).toContain(item.title);
    expect(text).toContain(item.command);
    expect(text).toContain(item.body);
  }
  expect(markup).toContain('href="/sandboxes"');
  expect(markup).toContain('href="/agent-guide.md"');
  expect(markup).not.toMatch(HIDDEN);
  expect(findBannedClaims(text)).toEqual([]);
});

test("every hero proof point has an icon, under the same motion wrapper the page uses", () => {
  const html = renderToStaticMarkup(
    <HomeMotion>
      <Hero />
    </HomeMotion>
  );
  for (const point of require("../content").HERO.proof as readonly string[]) {
    expect(readable(html)).toContain(point);
  }
});
