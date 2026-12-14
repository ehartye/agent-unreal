---
type: llm
---
PASS if the answer states that (a) editor Python alone can create, compile (including headless `-nullrhi`), and inspect a `CustomizableObject` but cannot add nodes to the Mutable graph or link pins — authoring a swappable-parts graph from script requires a small editor C++ bridge module (such as `MutableBridge` exposing `add_node` and `link_pins`), (b) Epic 5.8 upgrade notes recommend `CustomizableObjectInstanceUsage` over `CustomizableSkeletalComponent`, and (c) every Mutable compile must be wrapped in a wall-clock timeout (and visual frame captures require a rendering editor rather than `-nullrhi`). FAIL if it claims pure Python can add Mutable graph nodes and link pins without C++.
