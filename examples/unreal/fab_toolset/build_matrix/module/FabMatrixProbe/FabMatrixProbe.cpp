// The project module the Fab build matrix compiles: one translation unit that UBT must compile and link into the
// project binary for every plugin configuration. It does not reference Fab or ToolsetRegistry.
#include "Modules/ModuleManager.h"

int32 FabMatrixProbeValue()
{
	return 2026;
}

IMPLEMENT_PRIMARY_GAME_MODULE(FDefaultGameModuleImpl, FabMatrixProbe, "FabMatrixProbe");
