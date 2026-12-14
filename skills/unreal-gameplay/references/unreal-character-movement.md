# Character Movement Component (CMC) and tick prerequisites in Unreal 5.8

Target: Unreal Engine 5.8, Windows. `UCharacterMovementComponent` is Unreal's built-in, battle-hardened humanoid movement component on `ACharacter`. Use it for capsule characters, RVO avoidance, or code that writes `Velocity` directly; move to [Mover](unreal-mover.md) only when you need non-capsule roots, arbitrary gravity, or rollback prediction.

## Implicit owner tick prerequisite (`bTickBeforeOwner`)

- `[documented]` `UMovementComponent` sets `bTickBeforeOwner = true` by default in its constructor (`Engine/Source/Runtime/Engine/Private/Components/MovementComponent.cpp:35`; property declared at `Engine/Source/Runtime/Engine/Classes/GameFramework/MovementComponent.h:144`).
- `[documented]` In `UMovementComponent::RegisterComponentTickFunctions`, when `bTickBeforeOwner` is `true` and both the component and its owning `AActor` can tick, `UMovementComponent` registers an implicit prerequisite so movement ticks before the owner (`Owner->PrimaryActorTick.AddPrerequisite(this, PrimaryComponentTick);` at `Engine/Source/Runtime/Engine/Private/Components/MovementComponent.cpp:185-189`).
- `[documented]` `UCharacterMovementComponent` inherits this behaviour from `UMovementComponent`, so an `ACharacter` actor normally ticks after its `CharacterMovementComponent` (and `UpdatedComponent` also depends on the movement component via `SetUpdatedComponent`).

## Reversing tick order (`AActor` before `CharacterMovementComponent`)

- `[general]` Calling `GetCharacterMovement()->AddTickPrerequisiteActor(this)` while `bTickBeforeOwner` is still `true` creates a mutual cycle (`CharacterMovement -> Character` from `bTickBeforeOwner`, and `Character -> CharacterMovement` from `AddTickPrerequisiteActor`), so Unreal logs a tick prerequisite cycle every frame (`... because it would form a cycle.`).
- `[general]` When the character actor must tick **before** `CharacterMovementComponent` (for example, to compute actor-level state before the movement step), set `Movement->bTickBeforeOwner = false` (in the character constructor or before `RegisterComponentTickFunctions` runs) **before** calling `GetCharacterMovement()->AddTickPrerequisiteActor(this)`:

```cpp
// In AMyCharacter constructor (before tick registration):
if (UCharacterMovementComponent* MoveComp = GetCharacterMovement())
{
	MoveComp->bTickBeforeOwner = false;
	MoveComp->AddTickPrerequisiteActor(this);
}
```

- `[general]` If changing tick order dynamically after component registration, clear the existing prerequisite from `PrimaryActorTick` (`RemovePrerequisite`) as well as setting `bTickBeforeOwner = false` before adding the reverse prerequisite.
- `[general]` Never suppress tick cycle log warnings, globally disable tick prerequisites, or bypass `CharacterMovementComponent` with a custom `Tick` movement loop to hide the cycle.

## Sources

- `Engine/Source/Runtime/Engine/Classes/GameFramework/MovementComponent.h:144` (`UMovementComponent::bTickBeforeOwner`)
- `Engine/Source/Runtime/Engine/Private/Components/MovementComponent.cpp:35,185-189` (`UMovementComponent::UMovementComponent`, `RegisterComponentTickFunctions`)
- [Comparing Mover and Character Movement Component](https://dev.epicgames.com/documentation/en-us/unreal-engine/comparing-mover-and-character-movement-component-in-unreal-engine)
