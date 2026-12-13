# Kairos

## Register

product

## What it is

A from-scratch real-time financial charting engine (TypeScript, zero runtime dependencies) and the demo page that shows it off. Built for a hackathon whose judges grade live-feed correctness, API and cleanup, architecture and portability, product judgment and defended decisions.

## Users

- Hackathon judges: engineers who will wire the library into a test harness, break the feed on purpose, and read the code. They have minutes, not hours.
- Downstream: developers embedding a price chart in a web or mobile trading surface; traders reading it.

## The job

Show that the chart stays correct when the feed misbehaves, and that it says so. Every screen puts the live chart first and the proof (feed lab, lifecycle test, scale proof) one scroll away.

## Personality

Exact, calm, honest. The interface never hides a gap, a late correction or a stale feed.

Three themes ship in the demo, switchable from the Theme control (`?skin=`), all built from the public styling options:

- Pro terminal: dense, monospaced, dark first.
- Calm fintech: light first, large type, few visible controls (reference: Wealthsimple and Gemini chart screens from the Mobbin sweep).
- Instrument panel: feed health as the hero, lab-equipment character.

## Anti-references

- TradingView's fullscreen clutter: fifteen price labels, event badges on the candles.
- Tooltip boxes that cover the candles while scrubbing.
- Decorative motion. Motion here reports a state change (timeframe step, new tick, scale refit) or it is not there.

## Accessibility

Reduced motion is honoured in the engine and the page. Keyboard pan, zoom, go-live and escape. Text contrast at least 4.5:1 in every feel and theme. Up/down is never colour alone in the header (sign or arrow accompanies it).
