// Synthetic Fab toolset payloads for fab-driver.test.mjs. No real Fab content: placeholder ids, "Synthetic" titles and sellers.
// Each shape or string is built from an engine literal; the comment beside it names the file and line under Engine/Plugins of a
// UE 5.8 install (Fab plugin 0.0.23). Short forms as in fab-driver-checks.mjs: FT = Fab/Source/Fab/Private/FabToolset.cpp,
// FTJ = .../FabToolsetJson.cpp, FCC = .../FabCatalogClient.cpp, FCP = .../FabCatalogParser.cpp,
// FCPT = .../Tests/FabCatalogParserTest.cpp, TR = Experimental/ToolsetRegistry/Source/ToolsetRegistry/Private/ToolsetRegistry,
// MCPA = Experimental/ModelContextProtocol/Source/ModelContextProtocolEditor/Private/ModelContextProtocolToolsetRegistryAdapter.cpp.

export const IDS = Object.freeze({
  listing: '00000000-0000-0000-0000-000000000001',
  listing2: '00000000-0000-0000-0000-000000000002',
  listing3: '00000000-0000-0000-0000-000000000003',
  seller: '00000000-0000-0000-0000-0000000000a1',
  file1: 'synthetic-file-1',
  file2: 'synthetic-file-2',
});

/** Seller-written text in the fixtures; a receipt must never carry any of it. */
export const SELLER_TEXT = Object.freeze(['Synthetic listing one', 'Synthetic listing two', 'Synthetic listing three', 'Synthetic Seller', 'synthetic-category']);

// The two result routes.
// Python: UToolCallAsyncResultString's bIsComplete, Error, Value (ToolsetRegistry/Public/ToolsetRegistry/ToolCallAsyncResult.h:53, :66,
// ToolCallAsyncResultString.h:27). A success Value is FFabToolOutput's { "returnValue": "<tool JSON>" } (FT:286-294, FT:1519-1521).
export const wrap = (toolValue) => JSON.stringify({ returnValue: JSON.stringify(toolValue) });
export const pythonOk = (toolValue) => ({ complete: true, error: '', value: wrap(toolValue) });
export const pythonError = (text) => ({ complete: true, error: text, value: '' });
export const pythonPending = () => ({ complete: false, error: '', value: '' });
// MCP: MakeTextResult / MakeErrorResult (ModelContextProtocol/Public/ModelContextProtocolToolResults.h:71-78, 116-121), as the
// toolset dispatch sends them (MCPA:259-268).
export const mcpOk = (toolValue) => ({ content: [{ type: 'text', text: wrap(toolValue) }] });
export const mcpError = (text) => ({ content: [{ type: 'text', text }], isError: true });

const option = (assetFormat, extra = {}) => ({ assetFormat, ...extra });

/** search_fab_listings page: { query, results, nextCursor } (FTJ:989-1009); each result's fields from CatalogListingToJson (FTJ:363-418). */
export const listingsPage = () => ({
  query: 'synthetic',
  results: [
    {
      listingId: IDS.listing, title: 'Synthetic listing one', seller: 'Synthetic Seller', sellerId: IDS.seller, listingType: '3d-model',
      category: 'synthetic-category', fabUrl: `https://www.fab.com/listings/${IDS.listing}`, free: true,
      installOptions: [option('unreal-engine', { engineVersion: 'UE_5.6', distributionMethod: 'asset_pack' }), option('glb')],
    },
    {
      listingId: IDS.listing2, title: 'Synthetic listing two', seller: 'Synthetic Seller', sellerId: IDS.seller, listingType: 'material',
      free: false, installOptions: [],
    },
    { listingId: IDS.listing3, title: 'Synthetic listing three', seller: 'Synthetic Seller', listingType: '3d-model', free: false, installOptions: [] },
  ],
  nextCursor: 'synthetic-cursor-2',
});

/** search_fab_my_library page: owned always true, installable, notInstallableReason (FTJ:1082-1149, FTJ:1125-1137). Last page: no nextCursor (FTJ:1144-1147). */
export const libraryPage = () => ({
  query: '',
  results: [
    {
      listingId: IDS.listing, title: 'Synthetic listing one', seller: 'Synthetic Seller', sellerId: IDS.seller, listingType: '3d-model', owned: true,
      installable: true, installOptions: [option('unreal-engine', { engineVersion: 'UE_5.6', distributionMethod: 'asset_pack' })],
    },
    {
      listingId: IDS.listing2, title: 'Synthetic listing two', seller: 'Synthetic Seller', listingType: 'game-template', owned: true, installable: false,
      // The engine's own reason text (FTJ:793-794), not seller text.
      notInstallableReason: 'It has none of the formats install_fab_listing installs: unreal-engine, glb, gltf, fbx, converted-files or metahuman.',
    },
  ],
});

/** search_fab_sellers page: sellerId, sellerName, traderStatus, profileUrl (FTJ:1152-1185). */
export const sellersPage = () => ({
  query: 'Synthetic',
  results: [{ sellerId: IDS.seller, sellerName: 'Synthetic Seller', traderStatus: 'trader', profileUrl: 'https://www.fab.com/sellers/Synthetic' }],
});

/** get_fab_listing_details: listingId and the detail fields (FTJ:1012-1079). */
export const listingDetail = () => ({
  listingId: IDS.listing, title: 'Synthetic listing one', listingType: '3d-model', description: 'Synthetic description.', descriptionTruncated: false,
  tags: [], licenses: [], free: true,
});

/**
 * get_fab_listing_details with the provenance fields the ledger keeps: fabUrl, sent only when non-empty (FTJ:1064-1067), and the two
 * AI flags, always sent (FTJ:1076-1077); licences [{ name, licenseId, free }] (FTJ:232-252). The url is a placeholder with a query and
 * a fragment, so a test can check it is kept byte-exact.
 */
export const listingDetailWithProvenance = (listingId = IDS.listing) => ({
  ...listingDetail(), listingId, seller: 'Synthetic Seller',
  licenses: [{ name: 'Synthetic licence', licenseId: 'synthetic-licence', free: true }],
  fabUrl: `https://www.fab.com/listings/${listingId}?synthetic=1#placeholder`, aiTrainingForbidden: true, aiGenerated: false,
});

/** install_fab_listing, status handed-to-editor with kind (FTJ:876-909). */
export const installStarted = (kind = 'content') => ({
  listingId: IDS.listing, assetFormat: 'unreal-engine', engineVersion: 'UE_5.6', title: 'Synthetic listing one', status: 'handed-to-editor', kind,
  message: 'The download has started. Import progress appears in the editor; the asset is not ready yet.', // FTJ:907
});

/** install_fab_listing, status already-in-progress (FTJ:912-924). */
export const installAlreadyRunning = () => ({
  listingId: IDS.listing, assetFormat: 'glb', title: 'Synthetic listing one', status: 'already-in-progress',
  message: 'This asset is already downloading, started either by an earlier call or in the Fab tab. Nothing new was started. Progress appears in the editor; do not install it again.',
});

/** install_fab_listing, status choose-file with files [{ fileId, fileName }] (FTJ:947-975). */
export const installChooseFile = () => ({
  listingId: IDS.listing, assetFormat: 'fbx', title: 'Synthetic listing one', status: 'choose-file',
  files: [{ fileId: IDS.file1, fileName: 'synthetic_low.fbx' }, { fileId: IDS.file2, fileName: 'synthetic_high.fbx' }],
  message: 'Fab has several files for this format and nothing was downloaded.',
});

/** fab_sign_in: status browser-opened (FTJ:978-986). */
export const signInStarted = () => ({
  status: 'browser-opened',
  message: 'A browser window has been opened for Epic sign-in. The user must complete it there. Sign-in cannot be confirmed from here - call search_fab_my_library afterwards to check.',
});

// Fab's EULA refusal details, as Epic's parser test spells them (FCPT:1556, FCPT:1587), placed before the engine's suffix (FCC:219).
const EULA_SUFFIX = ' This cannot be accepted from here: to accept it, open the Fab plugin in the editor and choose Add to library or Download on any item, then try the install again.';
const UEM_EULA_DETAIL = 'You must accept the UEM EULA (https://www.unrealengine.com/eula/content) before downloading.';
const FAB_EULA_DETAIL = 'You must accept the Fab EULA (https://www.fab.com/eula) before downloading.';
const REGION_PREFIX = "Fab does not offer this listing in the user's region, so do not retry. Tell the user, and give them the listing's Fab page, where they may be able to get it. Fab's reason: ";

/**
 * Engine error strings, one entry per [expected state, text, source]. Dynamic parts (%ls, %d, server detail) are filled with
 * synthetic values; the fixed text is the engine's.
 */
export const ENGINE_ERRORS = Object.freeze([
  ['not-signed-in', 'Not signed in to Fab. Use fab_sign_in to sign in, then try again.', 'FCC:43'],
  ['sign-in-unavailable', 'Fab sign-in is not available in this editor, so your Fab library, listing details and downloads cannot be reached from here.', 'FCC:47'],
  ['sign-in-unavailable', 'Fab sign-in cannot be started in this editor session, and calling fab_sign_in again will fail the same way. Tell the user that Fab sign-in is not available in this editor, so search_fab_my_library, get_fab_listing_details and install_fab_listing cannot be used here. search_fab_listings does not need sign-in and still works.', 'FT:1373-1377'],
  ['sign-in-token-rejected', 'Fab did not accept the sign-in token. Try again shortly, or check the custom auth token in Fab settings if one is set.', 'FCC:392'],
  ['configuration-error', 'The Fab address in Fab settings is not https, so your Epic sign-in is not sent to it. Use an https address, or set a custom auth token for that backend.', 'FCC:49'],
  ['configuration-error', 'No Fab environment is configured.', 'FCC:621'],
  ['unreachable', 'Could not reach Fab. Check your network connection.', 'FCC:45, sent on no connection or timeout at FCC:503'],
  ['rate-limited', 'Too many requests to Fab. Wait a moment and try again.', 'FCC:431'],
  ['server-error', 'Fab is not responding correctly. Try again shortly.', 'FCC:436'],
  ['unexpected-response', 'Fab returned an unexpected response (HTTP 418).', 'FCC:439'],
  ['refused', 'Fab refused the request (HTTP 403).', 'FCC:417'],
  ['refused', 'Fab refused the request (HTTP 403): Forbidden', 'FCC:418'],
  ['filters-rejected', 'Fab rejected the search filters: listing_types: synthetic is not a valid choice', 'FCC:385, detail joined as at FCP:925'],
  ['download-rejected', 'Fab rejected the download request.', 'FCC:204'],
  ['endpoint-disabled', 'This Fab tool is not available now. Tell the user, and do not call this tool again in this conversation. The other Fab tools are switched on separately and may still work.', 'FCC:55-57'],
  ['mature-restricted', "This listing is mature (18+) content, and this account's age rating does not allow it. Tell the user it is not available to their account. Do not retry, and do not suggest changing a Fab setting.", 'FCC:60-62'],
  ['mature-sign-in-required', 'This listing is mature (18+) content, and Fab shows its details only to a signed-in account. Use fab_sign_in to sign in, then try again, or ask the user to open the listing on fab.com.', 'FCC:64-66'],
  ['region-restricted', `${REGION_PREFIX}This content is unavailable in your region`, 'FCC:181-184, detail FCPT:1611'],
  ['not-owned', "You don't appear to own a license to this listing, or it cannot be downloaded in that format.", 'FCC:228'],
  ['ambiguous-not-available', 'Fab has no such download. The listing may not offer that format or engine version, you may not own the license to it, or this account may not have the agents API enabled.', 'FCC:235-238'],
  ['ambiguous-not-available', 'Fab has no such download. The listing may not offer that format or engine version, you may not own the license to it, or this account may not have the agents API enabled. Fab says: Not found.', 'FCC:235-238 with FCC:170'],
  ['missing', 'Fab has no such listing, or this account does not have the agents API enabled.', 'FCC:426'],
  ['missing', 'Fab has no such listing, or it is not publicly visible. Fab says: Not found.', 'FCC:427 with FCC:170'],
  ['seller-search-unavailable', "Fab's seller search is not available: this Fab deployment may not have it yet, or this account does not have the agents API enabled.", 'FCC:897-898'],
  ['eula-not-accepted', `${UEM_EULA_DETAIL}${EULA_SUFFIX}`, 'FCC:219, detail FCPT:1556'],
  ['eula-not-accepted', `${FAB_EULA_DETAIL}${EULA_SUFFIX}`, 'FCC:219, detail FCPT:1587'],
  ['response-unreadable', 'Fab returned a response that could not be read as JSON.', 'FCP:386'],
  ['response-unreadable', "Fab's response did not contain a results list.", 'FCP:392'],
  ['response-unreadable', "Unrecognised download type 'synthetic' from Fab.", 'FCP:457'],
  ['install-not-possible', 'Fab returned no download for this format.', 'FCP:862'],
  ['install-not-possible', 'Fab resolved this listing to files rather than to an Unreal Engine build, which this tool does not install.', 'FT:1155-1156'],
  ['install-not-possible', 'Fab resolved this format to files the editor does not import (synthetic.usdz). glb, gltf, fbx and zip files are imported for these formats.', 'FT:1196-1199'],
  ['install-not-possible', 'Nothing was installed: Fab could not be asked whether this gltf archive is Quixel Megascans content, which decides how it is imported. The lookup failed: Too many requests to Fab. Wait a moment and try again.', 'FTJ:869-872'],
  ['install-not-started', 'The editor did not start this install, and its log says why. Tell the user it did not start. They can try installing it from the Fab tab.', 'FT:1302-1304'],
  ['incomplete', 'The editor shut down before this Fab request finished.', 'FT:151'],
  ['incomplete', 'Fab is not available because the editor is shutting down. Do not retry this call.', 'FT:32-33'],
  ['incomplete', 'Fab was shut down before the request completed.', 'FCC:20'],
  ['incomplete', 'The Fab environment changed while this request was in progress. Try again.', 'FCC:457'],
  ['invalid-arguments', 'InstallFabListing: the input is not a JSON object.', 'FT:1426'],
  ['invalid-arguments', 'An asset format in AssetFormats is not one Fab recognises. Use only unreal-engine, glb, gltf, fbx, converted-files, metahuman, uefn, uefn-source, unity, obj, usd, usdz, 3ds-max, blender, cinema-4d, maya, z-brush, texture-set or additional-files, separated by commas - or omit AssetFormats entirely.', 'FT:137-140'],
  ['invalid-arguments', 'SellerName must be 3 to 250 characters: the seller\'s name or part of it. Ask the user for more of the name if they gave fewer than 3 characters.', 'FT:815-817'],
  ['invalid-arguments', 'listingId must be copied unchanged from a search_fab_my_library or search_fab_listings result, and that one was not. Pass back the listingId the result returned.', 'FT:1009-1011'],
  ['invalid-arguments', 'UE_9.9 is newer than this editor\'s UE_5.8, and content built for it would not load here. Pass the engineVersion from the search result\'s installOptions instead.', 'FT:1052-1057'],
  ['invalid-arguments', 'A code plugin must be built for this editor\'s UE_5.8, and UE_5.6 is older. Its compiled modules would not load. Tell the user this listing has no build for this engine yet.', 'FT:1081-1086'],
  ['invalid-arguments', 'That is not a Fab listing uid.', 'FCC:51'],
  ['invalid-arguments', "Failed to serialize arguments JSON for tool 'FabToolset.FabToolset.SearchFabListings'.", 'MCPA:59'],
  ['unknown-tool', 'Unknown tool search_fab_listings', 'FT:1509'],
  ['unknown-tool', 'Tool not found', 'TR/Toolset.cpp:44'],
  ['unknown-tool', "Tool 'search_fab_listings' not found", 'MCPA:291'],
  ['toolset-not-registered', "Toolset 'FabToolset.FabToolset' not found", 'TR/ToolsetRegistry.cpp:209'],
  ['toolset-not-registered', 'Toolset not found', 'TR/Toolset.cpp:38'],
  ['registry-unavailable', 'Editor is not available', 'TR/ToolsetRegistrySubsystem.cpp:28'],
  ['registry-unavailable', 'ToolsetRegistrySubsystem subsystem is not available', 'TR/ToolsetRegistrySubsystem.cpp:36'],
  ['registry-unavailable', 'ToolsetRegistry not available', 'MCPA:41'],
]);

/**
 * Strings that share words with an engine literal but must not take its state. Each would be a mis-classification with a substring
 * matcher; [expected state, text, why].
 */
export const LOOKALIKE_ERRORS = Object.freeze([
  ['mature-sign-in-required', ENGINE_ERRORS.find(([s]) => s === 'mature-sign-in-required')[1], 'names fab_sign_in, but is the mature refusal (FCC:64-66)'],
  ['sign-in-unavailable', ENGINE_ERRORS.find(([, t]) => t.startsWith('Fab sign-in cannot be started'))[1], 'names fab_sign_in, but sign-in cannot start (FT:1373-1377)'],
  ['ambiguous-not-available', ENGINE_ERRORS.find(([s]) => s === 'ambiguous-not-available')[1], 'says "may not own", but is the 404 download reading (FCC:235-238)'],
  ['missing', "Fab has no such listing, or it is not publicly visible. Fab says: You don't appear to own a license to this listing, or it cannot be downloaded in that format.", 'server detail after a fixed prefix (FCC:168-170) cannot change the state'],
  ['install-not-possible', 'Nothing was installed: Fab could not be asked whether this gltf archive is Quixel Megascans content, which decides how it is imported. The lookup failed: Fab has no such listing, or it is not publicly visible.', 'a wrapped error (FTJ:869-872) keeps the wrapper\'s state, not the inner missing one'],
  ['unknown-error', 'Synthetic wrapper: Fab rejected the search filters: x', 'a prefix literal later in the string is not a prefix match'],
  ['region-restricted', `${REGION_PREFIX}You must accept the Fab EULA before downloading in your region`, 'region detail that names an EULA but lacks the EULA suffix'],
  ['unknown-error', 'Not signed in to Fab. Use fab_sign_in to sign in, then try again. (synthetic trailing text)', 'exact literals do not match with extra text'],
  ['unknown-error', UEM_EULA_DETAIL, 'an EULA detail without the engine suffix is not the engine message'],
  ['unknown-error', EULA_SUFFIX, 'the suffix alone, with no detail before it'],
  ['unknown-error', `${UEM_EULA_DETAIL}${EULA_SUFFIX} (synthetic trailing text)`, 'the EULA text must end the message, as FCC:219 writes it'],
  ['unknown-error', 'Synthetic future error the classifier has never seen.', 'anything unmatched'],
  ['missing', 'Fab has no such listing, or it is not publicly visible. Fab says: x: the input is not a JSON object.', 'server detail ending like FT:1426 keeps the 404 prefix state'],
  ['missing', `Fab has no such listing, or it is not publicly visible. Fab says: x${EULA_SUFFIX}`, 'server detail ending like the EULA suffix keeps the 404 prefix state (FCC:168-170)'],
  ['download-rejected', `Fab rejected the download request: x${EULA_SUFFIX}`, 'a 400 detail ending like the EULA suffix keeps the prefix state (FCC:204-205)'],
  ['unknown-error', 'SomeOtherTool: the input is not a JSON object.', 'FT:1426 names one of the six tools'],
  ['unknown-error', 'Synthetic wrapper. InstallFabListing: the input is not a JSON object.', 'FT:1426 is the whole string, not a suffix'],
]);
