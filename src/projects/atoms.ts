import { atom } from "jotai";
import { produce, type Draft } from "immer";
import { coalesce, getCost, roundNumber, sortResources, xrasRolesMap } from "../shared/helpers/utils";
import { routesAtom } from "../shared/routes";
import { unformatCurrency } from "../supporting-grants/currency";
import type { FosType, FundingAgency, GrantFormFieldName, SupportingGrant } from "../supporting-grants/types";
import type {
  Action,
  AllowedAction,
  AllowedActionsMap,
  Grant,
  Project,
  ProjectListEntry,
  Request,
  Resource,
  SearchedUser,
  User,
} from "./types";

// Every field GrantFields (supporting-grants) renders an input for, so
// disabled-field lists elsewhere can be derived from editableGrantFields()
// below rather than maintained as a second list that could drift from it.
export const ALL_GRANT_FIELDS: readonly GrantFormFieldName[] = [
  "fundingAgencyId",
  "grantNumber",
  "title",
  "piName",
  "isPending",
  "beginDate",
  "endDate",
  "primaryFosTypeId",
  "awardedAmount",
  "programOfficerName",
  "programOfficerEmail",
  "comments",
];

// Locked once an existing grant has already been awarded - matches
// GRANT_AWARDED_LOCKED_FIELDS in save_grants (xras_submit_access). A brand
// new grant (no grantId yet, so `grant` is omitted) or one still pending
// (`isPending` `null` or `true`) has every field editable; the number and the
// pending answer itself stop being editable the moment a grant's *persisted*
// `isPending` becomes `false`, so a manager can't un-award a grant or rewrite
// the number that identifies it after the fact.
const GRANT_AWARDED_LOCKED_FIELDS: readonly GrantFormFieldName[] = ["grantNumber", "isPending"];

export type GrantEditableField = GrantFormFieldName;

/**
 * Which of ALL_GRANT_FIELDS are currently editable for `grant` - every field,
 * unless `grant` is an already-awarded existing grant (persisted
 * `isPending === false`), in which case `grantNumber` and `isPending` are
 * locked. Called with no argument (a new, not-yet-created grant) returns
 * every field.
 */
export function editableGrantFields(
  grant?: Pick<Grant, "isPending"> | null,
): readonly GrantFormFieldName[] {
  if (grant?.isPending !== false) return ALL_GRANT_FIELDS;
  return ALL_GRANT_FIELDS.filter((field) => !GRANT_AWARDED_LOCKED_FIELDS.includes(field));
}

/**
 * A set of edits from the edit/add grant form, in the form's own (string-ish)
 * shape - the same shape SupportingGrant/GrantFields work in. saveGrantAtom
 * and createGrantAtom normalize each field via normalizeGrantValue() before
 * diffing or sending it.
 */
export type GrantEdits = Partial<Pick<SupportingGrant, GrantFormFieldName>>;

/**
 * Copies one field from a submitted SupportingGrant onto a GrantEdits
 * accumulator, for AddGrantModal/GrantEditModal's `for (const field of
 * editableGrantFields(...)) ...` submit loops. A plain
 * `values[field] = edited[field]` doesn't type-check there: `field`'s type
 * (GrantFormFieldName) isn't tied to a single generic type parameter shared
 * by both the read and the write, so TypeScript can't confirm the two
 * generic index accesses resolve to the same key's type and collapses the
 * assignment target to `undefined`. Pinning both sides to one `K` here is
 * the standard workaround.
 */
export function copyGrantField<K extends GrantFormFieldName>(
  values: GrantEdits,
  edited: Pick<SupportingGrant, GrantFormFieldName>,
  field: K,
): void {
  values[field] = edited[field];
}

/**
 * Converts one form-shaped field value (a select's string id, the currency
 * input's display string, ...) into the shape the API and Grant state use:
 * a number or null for the two id fields and the awarded amount, a boolean or
 * null for isPending, and `?? ""` otherwise so a `null` (the API's "no
 * value") and an emptied input compare equal.
 */
function normalizeGrantValue(
  field: GrantFormFieldName,
  value: unknown,
): string | number | boolean | null {
  if (field === "isPending") return (value as boolean | null | undefined) ?? null;
  if (field === "fundingAgencyId" || field === "primaryFosTypeId") {
    return value == null || value === "" ? null : Number(value);
  }
  if (field === "awardedAmount") {
    const unformatted = unformatCurrency(value as string | number | null | undefined);
    return unformatted === "" ? null : Number(unformatted);
  }
  return (value as string | null | undefined) ?? "";
}

export const statuses = {
  error: "error",
  pending: "pending",
  success: "success",
} as const;

type ApiState = {
  error: string | null;
  projectsList: ProjectListEntry[];
  projectListLoading: boolean;
  projects: Record<string, Project>;
  requests: Record<string, Request>;
  username: string | null;
  fundingAgencies: FundingAgency[];
  fosTypes: FosType[];
};

const initialApiState: ApiState = {
  error: null,
  projectsList: [],
  projectListLoading: false,
  projects: {},
  requests: {},
  username: null,
  fundingAgencies: [],
  fosTypes: [],
};

export const apiStateAtom = atom<ApiState>(initialApiState);

export const errorAtom = atom((get) => get(apiStateAtom).error);
export const projectsListAtom = atom((get) => get(apiStateAtom).projectsList);
export const projectListLoadingAtom = atom((get) => get(apiStateAtom).projectListLoading);
export const usernameAtom = atom((get) => get(apiStateAtom).username);
export const requestsAtom = atom((get) => get(apiStateAtom).requests);

// The select-list contents for editing a supporting grant, served alongside
// the projects themselves by projects.json (ProjectsController#list_projects
// in xras_submit_access) and stored in apiState like everything else that
// endpoint answers with.
//
// GrantEditModal and AddGrantModal read these rather than the
// supporting-grants module's own fundingAgenciesAtom/fosTypesAtom - those are
// scoped to whatever local store GrantFields is rendered under, so the modals
// re-hydrate that store from these.
export const grantFundingAgenciesAtom = atom((get) => get(apiStateAtom).fundingAgencies);
export const grantFosTypesAtom = atom((get) => get(apiStateAtom).fosTypes);

// The allocations program's name, for copy that would otherwise say "ACCESS"
// to another host's users. Hydrated by Projects from the mount's
// `allocationsProcessName` option.
export const allocationsProcessNameAtom = atom("ACCESS");

// Whether the host has credits and exchanges at all. Hydrated by Projects from
// the mount's `useCredits` option. Project-wide rather than `request.usesCredits`
// because an ACCESS Maximize request has `usesCredits: false` and still
// exchanges, through the Transfer alias.
export const useCreditsAtom = atom(true);

function update(get: (a: typeof apiStateAtom) => ApiState, set: any, recipe: (draft: Draft<ApiState>) => void) {
  set(apiStateAtom, produce(get(apiStateAtom), recipe));
}

// ---------------------------------------------------------------------------
// Pure data-shaping helpers (ported from apiSlice.js)
// ---------------------------------------------------------------------------

const getSortDate = (request: any) =>
  request.endDate || request.startDate || (request.actions[0] || {}).entryDate;

const getUserSortKey = (user: { role: string; lastName: string; firstName: string }) =>
  `${({ pi: "01", co_pi: "02", allocation_manager: "03" } as Record<string, string>)[user.role] || "04"} ${
    user.lastName
  }, ${user.firstName}`;

const sortRelativeOrder = (a: { relativeOrder: number }, b: { relativeOrder: number }) =>
  a.relativeOrder < b.relativeOrder ? -1 : 1;

const makeResource = ({
  allocationState,
  amountAllocated,
  amountApproved,
  amountRequested,
  amountUsed,
  attributeSets,
  baseExchangeRate,
  currentExchangeRate,
  currentExchangeRateEndDate,
  currentExchangeRateType,
  dependentResourceXrasIds,
  displayResourceName,
  endDate,
  exchangeRate,
  minimumExchange,
  negativeOnly,
  organizationId,
  organizationFaviconUrl,
  organizationName,
  reportsUsage,
  resourceRepositoryKey,
  resourceType,
  startDate,
  unitType,
  userGuideUrl,
  xrasResourceId,
}: any): Resource => {
  const isBoolean = unitType == "Yes / No";
  const isCredit = unitType == "ACCESS Credits";
  return {
    allocated: roundNumber(coalesce(amountAllocated, amountApproved) || 0, 0, "floor"),
    decimalPlaces: 0,
    endDate,
    exchangeRates: {
      base: {
        type: "base",
        unitCost: !isBoolean ? baseExchangeRate || exchangeRate : 0,
      },
      current: {
        endDate: currentExchangeRateEndDate,
        type: (currentExchangeRateType || "base").toLowerCase(),
        unitCost: !isBoolean ? currentExchangeRate || exchangeRate : 0,
      },
    },
    // The API can send a resource with nothing but amounts (older xras_api
    // builds did this for resources with no repository key); one such resource
    // must not crash the whole My Projects page.
    icon: isCredit ? "credit" : (resourceType || "").toLowerCase(),
    isActive: allocationState == "active",
    isBoolean,
    isCredit,
    isFake: false,
    isUnderReview: false,
    isNew: false,
    minimumExchange: minimumExchange,
    name: (displayResourceName || "").trim(),
    negativeOnly: negativeOnly ?? false,
    questions: (attributeSets || [])
      .filter(({ isActive }: any) => isActive)
      .sort(sortRelativeOrder)
      .map((attrSet: any) => ({
        attributeSetId: attrSet.attributeSetId,
        attributes: attrSet.attributes.sort(sortRelativeOrder).map((attr: any) => ({
          required: attr.isRequired,
          resourceAttributeId: attr.resourceAttributeId,
          label: attr.attributeName,
        })),
        fieldType: attrSet.attributeSetRelationType,
        label: attrSet.attributeSetName,
        resourceId: xrasResourceId,
        values: [],
      })),
    resourceProvider: {
      organizationId: organizationId,
      name: organizationName,
      favicon: organizationFaviconUrl,
    },
    requested: roundNumber(coalesce(amountRequested, amountAllocated) || 0, 0, "floor"),
    requires: dependentResourceXrasIds || [],
    resourceId: xrasResourceId,
    resourceRepositoryKey,
    startDate,
    type: resourceType,
    unit: unitType,
    // A host whose resources don't all report usage back to accounting marks
    // the ones that don't with `reportsUsage: false`; their amountUsed is a
    // meaningless zero, not "nothing used yet", so it becomes null rather than
    // a balance the UI would present as fully available. Absent means true,
    // which is every resource on ACCESS.
    used: reportsUsage === false ? null : roundNumber(amountUsed || 0, 0, "ceil"),
    userGuideUrl,
  };
};

// The API's grant hash (V1::Utils::Grant.to_hash in xras_api) already uses
// these exact key names, so this is mostly a typed pass-through - but it's
// still spelled out field-by-field, like makeResource above, rather than a
// blind spread, so a payload that adds a new key doesn't silently leak into
// state untyped.
const makeGrant = ({
  grantId,
  fundingAgencyId,
  fundingAgencyName,
  fundingAgencyAbbr,
  grantNumber,
  piName,
  title,
  beginDate,
  endDate,
  awardedAmount,
  awardedUnits,
  percentageAward,
  programOfficerName,
  programOfficerEmail,
  isPending,
  subAwardNumber,
  comments,
  primaryFosTypeId,
  primaryFosType,
}: any): Grant => ({
  grantId,
  fundingAgencyId,
  fundingAgencyName,
  fundingAgencyAbbr,
  grantNumber,
  piName,
  title,
  beginDate,
  endDate,
  awardedAmount,
  awardedUnits,
  percentageAward,
  programOfficerName,
  programOfficerEmail,
  isPending,
  subAwardNumber,
  comments,
  primaryFosTypeId,
  primaryFosType,
});

const makeAllowedActionsMap = (allowedActions: any[], useCredits: boolean): AllowedActionsMap => {
  const result: AllowedActionsMap = {};
  for (const { actionType, allowedResources, opportunityId, opportunityName } of allowedActions) {
    const action: AllowedAction = {
      name: actionType,
      resources: allowedResources.map(makeResource).sort(sortResources),
      opportunityId,
      opportunityName,
    };
    if (actionType in result) {
      const existing = result[actionType];
      result[actionType] = Array.isArray(existing) ? [...existing, action] : [existing, action];
    } else {
      result[actionType] = action;
    }
  }

  // Alias transfer to exchange to make component logic simpler.
  // FIXME: Remove this when exchanges are enabled for Maximize requests in the
  // rules engine. Without credits a Transfer is its own action, not an
  // exchange, so the exchange UI stays off.
  if (useCredits && "Transfer" in result && !("Exchange" in result)) result.Exchange = result.Transfer;
  return result;
};

const addRequest = (
  draft: Draft<ApiState>,
  {
    actions,
    allocationType,
    allowedActions,
    endDate,
    grants,
    requestId,
    requestType,
    resources,
    startDate,
    status,
    timeStatus,
  }: any,
  { entryDate, grantNumber }: { entryDate: string; grantNumber: string },
  useCredits: boolean,
) => {
  resources = resources || [];
  const request: Request = {
    actions: actions.map(
      ({
        actionId,
        actionStatusType,
        actionType,
        allowedOperations,
        approvedStartDate,
        detailAvailable,
        entryDate,
        isRequest,
        requestedStartDate,
        resources,
      }: any): Action => ({
        actionId,
        allowedOperations,
        detailAvailable,
        date: (entryDate || approvedStartDate || requestedStartDate).split("T")[0],
        deleteStatus: null,
        isRequest,
        resources: resources.map(makeResource).sort(sortResources),
        showDeleteModal: false,
        status: actionStatusType,
        type: actionType,
      }),
    ),
    allocationType,
    allowedActions: makeAllowedActionsMap(allowedActions, useCredits),
    endDate,
    entryDate,
    exchangeActionId: null,
    exchangeActionEditable: true,
    exchangeErrors: [],
    exchangeStatus: null,
    grantNumber,
    // `grants` stays `undefined` (not `[]`) when the host API omits the key
    // entirely, so Request.tsx can tell "no grants" from "grants not
    // supported yet" and gate the tab on that - see the Grant type comment.
    grants: grants ? grants.map(makeGrant) : undefined,
    editGrantId: null,
    grantsErrors: undefined,
    grantsStatus: null,
    isMaximize: allocationType == "Maximize",
    requestId,
    resources: resources
      .map(makeResource)
      .filter((res: Resource) => res.isCredit || res.allocated > 0)
      .sort(sortResources),
    resourcesReason: "",
    pendingTransfer: null,
    returnedForCorrections: actions.find((action: any) => action.returnedForCorrections) ? true : false,
    returnedForCorrectionsNotes: actions.map((action: any) => action.adminComments).join(","),
    showActionsModal: false,
    showAddGrantModal: false,
    showConfirmModal: false,
    showResourcesModal: false,
    startDate,
    status,
    timeStatus,
    type: requestType,
    usageDetail: null,
    usageDetailStatus: null,
    usesCredits: ["Explore", "Discover", "Accelerate"].includes(allocationType),
  };

  // Find a pending exchange action, if there is one.
  let exchangeResources: Record<number, Resource> = {};
  for (const action of request.actions) {
    if (
      ["Exchange", "Transfer"].includes(action.type) &&
      ["Submitted", "Under Review", "Incomplete"].includes(action.status)
    ) {
      if (!useCredits) {
        // The table keeps showing the current allocation; the pending
        // transfer is only mentioned in a notice.
        request.pendingTransfer = { actionId: action.actionId, status: action.status };
        break;
      }
      request.exchangeActionId = action.actionId;
      request.exchangeActionEditable = action.status === "Incomplete";
      for (const res of action.resources) exchangeResources[res.resourceId] = res;
      for (const res of request.resources) {
        if (res.resourceId in exchangeResources) {
          res.requested += exchangeResources[res.resourceId].requested;
          delete exchangeResources[res.resourceId];
        }
      }
      request.resources.push(
        ...Object.values(exchangeResources).map((res) => ({ ...res, isNew: true })),
      );
      break;
    }
  }

  const exchangeAction = request.allowedActions.Exchange || request.allowedActions.Transfer;
  const exchangeActionSingle = Array.isArray(exchangeAction) ? exchangeAction[0] : exchangeAction;

  if (exchangeActionSingle) {
    // Create a mapping of available resources.
    exchangeResources = {};
    for (const resource of exchangeActionSingle.resources) exchangeResources[resource.resourceId] = resource;

    // Iterate over all current resources in the request.
    for (const resource of request.resources)
      if (resource.resourceId in exchangeResources) {
        // Add resource questions.
        resource.questions = exchangeResources[resource.resourceId].questions || [];
        // Add required resource IDs.
        resource.requires = exchangeResources[resource.resourceId].requires || [];
        // The decommissioned flag only comes back on the Exchange action's
        // resource list, not on the request's own resources, so a resource
        // already held in the request learns it from here.
        resource.negativeOnly = exchangeResources[resource.resourceId].negativeOnly ?? false;
      }
  }

  // Ensure all requests have a credit-like resource (unless the host has no
  // credits).
  if (useCredits && request.resources.length && !request.resources.find((res) => res.isCredit))
    request.resources.push(
      (exchangeActionSingle && exchangeActionSingle.resources.find((res: Resource) => res.isCredit)) || {
        allocated: 0,
        decimalPlaces: 0,
        exchangeRates: {
          base: { type: "base", unitCost: 1.0 },
          current: { type: "base", unitCost: 1.0 },
        },
        icon: "credit",
        isActive: true,
        isBoolean: false,
        isCredit: true,
        isFake: true,
        isUnderReview: false,
        isNew: false,
        minimumExchange: 0,
        name: "Credit Equivalents",
        negativeOnly: false,
        requested: 0,
        requires: [],
        resourceId: 0,
        resourceProvider: { name: "" },
        unit: "Credit Equivalents",
        used: 0,
      },
    );

  draft.requests[requestId] = request as Draft<Request>;
};

const addProject = (
  draft: Draft<ApiState>,
  {
    grantNumber,
    internationalUserRequests = null,
    projectManager,
    requestMasterId,
    requests,
    title,
    users,
  }: any,
  projectStatus: string,
  useCredits: boolean,
) => {
  grantNumber = grantNumber || requestMasterId;
  requests.sort((a: any, b: any) => (getSortDate(a) > getSortDate(b) ? -1 : 1));
  const currentRequest = requests.find((request: any) => request.timeStatus == "current");
  const currentRequestId = currentRequest ? currentRequest.requestId : null;
  // A refresh of a project that's already on screen (see createGrantAtom)
  // leaves the user on the request and tab they were looking at, as long as
  // that request is still there.
  const previous = draft.projects[grantNumber];
  const keepSelection =
    previous?.selectedRequestId != null &&
    requests.some((request: any) => request.requestId == previous.selectedRequestId);
  draft.projects[grantNumber] = {
    currentRequestId,
    grantNumber,
    internationalUserRequests,
    isManager: projectManager,
    requestsList: requests.map((request: any) => {
      const { actions, allocationType, endDate, requestId, startDate, status } = request;
      const entryDate = actions
        .map(({ entryDate }: any) => entryDate)
        .sort()[0]
        .split("T")[0];
      addRequest(draft, request, { entryDate, grantNumber }, useCredits);
      return { allocationType, endDate, entryDate, requestId, startDate, status };
    }),
    selectedRequestId: keepSelection ? previous.selectedRequestId : currentRequestId || requests[0].requestId,
    status: projectStatus,
    tab: keepSelection ? previous.tab : "overview",
    title,
    users: users
      .map(
        ({
          canChangeRoles,
          eligibleReason,
          email,
          firstName,
          isEligible,
          lastName,
          organization,
          resources,
          role,
          username,
        }: any): User => {
          const userResources = resources.filter(
            (res: any) => res.userAccountState == "active" && res.unitType != "ACCESS Credits",
          );
          const resourceIds = userResources.map((res: any) => res.xrasResourceId);
          const resourceAccountPendingIds = userResources
            .filter((res: any) => res.resourceProviderState == "pending-active")
            .map((res: any) => res.xrasResourceId);
          const resourceAccountInactiveIds = resources
            .filter((res: any) => res.userAccountState != "active")
            .map((res: any) => res.xrasResourceId);
          const resourceUsernames: Record<number, string> = {};
          for (const res of userResources) resourceUsernames[res.xrasResourceId] = res.resourceUsername;
          return {
            canChangeRoles,
            eligibility: isEligible,
            eligibilityReason: eligibleReason,
            email,
            firstName,
            initialResourceIds: [...resourceIds],
            initialRole: role,
            lastName,
            organization,
            resourceAccountPendingIds,
            resourceAccountInactiveIds,
            resourceIds,
            resourceUsernames,
            role,
            username,
          };
        },
      )
      .sort((a: User, b: User) => (getUserSortKey(a) < getUserSortKey(b) ? -1 : 1)),
    usersNewRowIndex: 0,
    usersStatus: null,
  } as Draft<Project>;
  draft.projects[grantNumber].currentUser = draft.projects[grantNumber].users.find(
    ({ username }) => username == draft.username,
  );
};

const addResourceAndDeps = (resourceId: number, request: Draft<Request>) => {
  const exchangeAction = request.allowedActions.Exchange;
  const exchangeActionSingle = Array.isArray(exchangeAction) ? exchangeAction[0] : exchangeAction;
  if (!exchangeActionSingle) return;

  const exchangeResourcesMap: Record<number, Resource> = {};
  for (const res of exchangeActionSingle.resources) exchangeResourcesMap[res.resourceId] = res;

  const currentIds = request.resources.map((resource) => resource.resourceId);
  const requiredIds = exchangeResourcesMap[resourceId].requires || [];
  const addRequiredIds = !requiredIds.some((requiredId) => currentIds.includes(requiredId));

  const addIds = [resourceId, ...(addRequiredIds ? requiredIds : [])].filter(
    (id) => id in exchangeResourcesMap && !currentIds.includes(id),
  );

  request.resources.push(
    ...addIds.map((resourceId) => ({
      ...exchangeResourcesMap[resourceId],
      allocated: 0,
      isNew: true,
      used: 0,
      requested: 0,
    })),
  );
};

const arrayEquals = (a: unknown[], b: unknown[]) => {
  a = [...a].sort();
  b = [...b].sort();
  return a.length === b.length && a.every((value, index) => value === b[index]);
};

export const filterResource = ({ allocated, isActive, isCredit }: Resource) =>
  allocated > 0 && isActive && !isCredit;

const updateUserHasChanges = (user: Draft<User>) =>
  (user.hasChanges =
    user.isNew || user.role != user.initialRole || !arrayEquals(user.resourceIds, user.initialResourceIds));

const getAuthToken = () =>
  document.querySelector<HTMLMetaElement>('meta[name="csrf-token"]')?.content ?? "";

// A write atom rather than a plain exported function so it can read the
// caller's per-store `routesAtom` (see src/shared/routes.ts) instead of the
// `config.routes` singleton: Users.tsx (its only caller) already renders
// inside the projects store's `Provider`, so `useSetAtom(searchUsersAtom)`
// there is a drop-in replacement for calling this directly.
export const searchUsersAtom = atom(null, async (get, _set, searchText: string): Promise<SearchedUser[]> => {
  const params = new URLSearchParams({ q: searchText });
  const res = await fetch(`${get(routesAtom).search_people_path()}?${params}`);
  return (await res.json()).map(
    ({
      can_change_roles,
      eligible_reason,
      email,
      first_name,
      is_eligible,
      last_name,
      username,
      organization,
    }: any): SearchedUser => ({
      canChangeRoles: can_change_roles,
      eligibility: is_eligible,
      eligibilityReason: eligible_reason,
      email,
      firstName: first_name,
      lastName: last_name,
      username,
      organization,
    }),
  );
});

// ---------------------------------------------------------------------------
// Async actions (ported from createAsyncThunk usages)
// ---------------------------------------------------------------------------

// `background` refreshes the list without the loading spinner. The spinner
// replaces every project (see Projects.tsx), unmounting them, so each one
// would lose its expanded/collapsed state and the page would appear to reload.
export const fetchProjectsListAtom = atom(
  null,
  async (get, set, username: string, { background = false }: { background?: boolean } = {}) => {
    if (!background)
      set(apiStateAtom, produce(get(apiStateAtom), (draft) => {
        draft.projectListLoading = true;
      }));

    const res = await fetch(`${get(routesAtom).projects_path()}.json`);
    // A failed background refresh leaves the projects already on screen alone
    // rather than replacing them all with an error.
    if (res.status != 200 && background) return;
    if (res.status != 200) {
      update(get, set, (draft) => {
        draft.error = "Failed to load project list.";
        draft.projectListLoading = false;
      });
      return;
    }

    const body = await res.json();
    const projectsList = body.result;
    const useCredits = get(useCreditsAtom);
    projectsList.sort((a: any, b: any) => (getSortDate(a.requests[0]) > getSortDate(b.requests[0]) ? -1 : 1));

    update(get, set, (draft) => {
      draft.username = username;
      // Alongside the projects: the select lists for editing a supporting grant
      // (see grantFundingAgenciesAtom). Defaulted rather than required so a
      // client serving only `result` still loads its projects - the grants tab
      // just can't offer a choice of funding agency or field of science.
      draft.fundingAgencies = body.fundingAgencies ?? [];
      draft.fosTypes = body.fosTypes ?? [];
      draft.projectsList = projectsList.map((project: any) => {
        const { grantNumber, requestMasterId, requests, status, title } = project;
        const returnedForCorrections =
          project.requests.filter((r: any) => r.actions.filter((a: any) => a.returnedForCorrections).length > 0)
            .length > 0;
        const projectStatus = returnedForCorrections
          ? "Returned for Corrections"
          : status ||
            (requests &&
              (requests.find(({ timeStatus }: any) => timeStatus == "current")
                ? "Active"
                : requests[0].timeStatus == "past"
                  ? "Inactive"
                  : requests[0].status));
        if (requests) addProject(draft, project, projectStatus, useCredits);
        return { grantNumber: grantNumber || requestMasterId, status: projectStatus, title };
      });
      draft.projectListLoading = false;
    });
  },
);

export const fetchProjectDetailAtom = atom(null, (get, set, grantNumber: string) => {
  update(get, set, (draft) => {
    draft.projects[grantNumber] = { error: "Failed to load project data." } as Draft<Project>;
  });
});

export const fetchRequestDetailAtom = atom(null, (get, set, requestId: number) => {
  update(get, set, (draft) => {
    draft.requests[requestId] = { error: "Failed to load request data." } as Draft<Request>;
  });
});

export const fetchUsageDetailAtom = atom(
  null,
  async (
    get,
    set,
    {
      grantNumber,
      requestId,
      resourceRepositoryKey,
    }: { grantNumber: string; requestId: number; resourceRepositoryKey: string },
  ) => {
    update(get, set, (draft) => {
      draft.requests[requestId].usageDetailStatus = statuses.pending;
    });

    const res = await fetch(`${get(routesAtom).usage_detail_path(grantNumber, resourceRepositoryKey)}.json`);
    if (res.status == 200) {
      const usageDetail = (await res.json()).usage;
      update(get, set, (draft) => {
        draft.requests[requestId].usageDetail = usageDetail;
        draft.requests[requestId].usageDetailStatus = statuses.success;
      });
    } else {
      update(get, set, (draft) => {
        draft.requests[requestId].usageDetailStatus = statuses.error;
      });
    }
  },
);

export const deleteActionAtom = atom(
  null,
  async (get, set, { actionId, requestId }: { actionId: number; requestId: number }) => {
    const request = get(apiStateAtom).requests[requestId];
    const action = request.actions.find((requestAction) => requestAction.actionId == actionId);
    if (!action || !action.allowedOperations || !action.allowedOperations.includes("Delete")) return;

    update(get, set, (draft) => {
      const requestAction = draft.requests[requestId].actions.find((a) => a.actionId == actionId);
      if (requestAction) requestAction.deleteStatus = statuses.pending;
    });

    const url = get(routesAtom).request_action_path(request.requestId, action.actionId);
    const data: Record<string, string> = {
      _method: "delete",
      authenticity_token: getAuthToken(),
    };
    const res = await fetch(url, {
      body: Object.keys(data)
        .map((key) => `${encodeURIComponent(key)}=${encodeURIComponent(data[key])}`)
        .join("&"),
      headers: { "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8" },
      method: "POST",
    });

    // After a successful POST, the API returns a redirect to the action page.
    update(get, set, (draft) => {
      const draftRequest = draft.requests[requestId];
      const requestAction = draftRequest.actions.find((a) => a.actionId == actionId);
      if (!requestAction) return;

      if (res.status == 200) {
        if (requestAction.isRequest) {
          draftRequest.error = "This request has been deleted.";
          requestAction.allowedOperations = [];
        } else {
          draftRequest.actions = draftRequest.actions.filter((a) => a.actionId != requestAction.actionId);
        }
        requestAction.deleteStatus = statuses.success;
        requestAction.showDeleteModal = false;
      } else {
        requestAction.deleteStatus = statuses.error;
      }
    });
  },
);

// Saves one grant - the one the edit modal has open. `values` comes from the
// modal's own form state, so this is where it first meets the copy in
// `grants`: only the fields that are currently editable (editableGrantFields)
// AND actually differ from the stored grant are sent (the server enforces the
// same allowlist, but there's no reason to send fields the user never
// touched or can't reach), and on success the new values are written into
// `grants`, which is the baseline for the next edit.
export const saveGrantAtom = atom(
  null,
  async (
    get,
    set,
    {
      requestId,
      grantId,
      values,
    }: {
      requestId: number;
      grantId: number;
      values: GrantEdits;
    },
  ) => {
    const request = get(apiStateAtom).requests[requestId];
    const grant = (request.grants || []).find((g) => g.grantId == grantId);
    if (!grant) return;

    // Both sides go through the same normalization, so a stored `null` (the
    // API's "no value") and a same-valued but differently-typed form input
    // (an id as a string, an amount still in its currency formatting) don't
    // register as a change against each other.
    const changes: Record<string, string | number | boolean | null> = {};
    for (const field of editableGrantFields(grant)) {
      if (!(field in values)) continue;
      const next = normalizeGrantValue(field, values[field]);
      const current = normalizeGrantValue(field, (grant as Record<string, unknown>)[field]);
      if (next !== current) changes[field] = next;
    }

    if (Object.keys(changes).length === 0) {
      update(get, set, (draft) => {
        draft.requests[requestId].editGrantId = null;
      });
      return;
    }

    update(get, set, (draft) => {
      draft.requests[requestId].grantsStatus = statuses.pending;
      draft.requests[requestId].grantsErrors = undefined;
    });

    const data = {
      requestId,
      grants: [{ grantId, ...changes }],
      authenticity_token: getAuthToken(),
    };

    const res = await fetch(get(routesAtom).projects_save_grants_path(), {
      method: "POST",
      body: JSON.stringify(data),
      headers: { "Content-Type": "application/json" },
    });

    if (res.status == 200) {
      update(get, set, (draft) => {
        const draftRequest = draft.requests[requestId];
        const draftGrant = (draftRequest.grants || []).find((g) => g.grantId == grantId);
        if (draftGrant) Object.assign(draftGrant, changes);
        draftRequest.editGrantId = null;
        draftRequest.grantsErrors = undefined;
        draftRequest.grantsStatus = statuses.success;
      });
      return;
    }

    // 403 (not a grant manager) and 422 (validation failure, e.g. xras_api's
    // date-overlap check) both carry an `errors` array - see save_grants in
    // xras_submit_access. The modal stays open so the errors land next to the
    // fields that caused them.
    let errors: string[] = [];
    try {
      const body = await res.json();
      errors = body.errors;
    } catch {
      errors = ["Unable to save changes"];
    }
    update(get, set, (draft) => {
      draft.requests[requestId].grantsErrors = errors;
      draft.requests[requestId].grantsStatus = statuses.error;
    });
  },
);

// Marks a grant as never having been awarded after all, per the "Grant Was
// Not Awarded" button in the edit modal (GrantEditModal.tsx) - only ever
// offered for a grant whose `isPending` is still `true`, so there's no
// awarded state to reconcile server-side. save_grants (xras_submit_access)
// treats a `grants[]` entry of `{ grantId, notAwarded: true }` as a request to
// drop the grant entirely, with no other fields in it. It's the same payload
// shape saveGrantAtom sends - save_grants needs the requestId to find the
// grant at all, and only permits grant fields inside `grants[]`.
export const notAwardedAtom = atom(
  null,
  async (get, set, { requestId, grantId }: { requestId: number; grantId: number }) => {
    const request = get(apiStateAtom).requests[requestId];
    const grant = (request.grants || []).find((g) => g.grantId == grantId);
    if (!grant) return;

    update(get, set, (draft) => {
      draft.requests[requestId].grantsStatus = statuses.pending;
      draft.requests[requestId].grantsErrors = undefined;
    });

    const data = {
      requestId,
      grants: [{ grantId, notAwarded: true }],
      authenticity_token: getAuthToken(),
    };

    const res = await fetch(get(routesAtom).projects_save_grants_path(), {
      method: "POST",
      body: JSON.stringify(data),
      headers: { "Content-Type": "application/json" },
    });

    if (res.status == 200) {
      update(get, set, (draft) => {
        const draftRequest = draft.requests[requestId];
        draftRequest.grants = (draftRequest.grants || []).filter((g) => g.grantId != grantId);
        draftRequest.editGrantId = null;
        draftRequest.grantsErrors = undefined;
        draftRequest.grantsStatus = statuses.success;
      });
      return;
    }

    let errors: string[] = [];
    try {
      const body = await res.json();
      errors = body.errors;
    } catch {
      errors = ["Unable to save changes"];
    }
    update(get, set, (draft) => {
      draft.requests[requestId].grantsErrors = errors;
      draft.requests[requestId].grantsStatus = statuses.error;
    });
  },
);

// Creates a new supporting grant on a request, from the Add Supporting Grant
// modal (AddGrantModal.tsx). Sent as a `grants[]` entry with no `grantId` -
// save_grants (xras_submit_access) treats that as a creation - and every
// currently-editable field (which, for a not-yet-created grant, is all of
// them - see editableGrantFields()) is sent, since there is no prior stored
// value to diff against.
//
// save_grants returns no body on success, for a create exactly as for an
// edit (an ordinary `head :ok`), so there is no id or denormalized display
// fields (fundingAgencyName, primaryFosType, ...) to read the new grant back
// from directly. Re-fetching the whole projects list is the only mechanism
// this module already has for turning the API's raw shape into a fully
// formed Grant, so that's what a successful create falls back on, as a
// background refresh of all of the user's projects rather than just this
// one. fetchProjectsListAtom also rebuilds every Request from
// scratch (see addRequest()), which is what resets showAddGrantModal back to
// false and closes this modal on success.
export const createGrantAtom = atom(
  null,
  async (
    get,
    set,
    {
      requestId,
      username,
      values,
    }: {
      requestId: number;
      username: string;
      values: GrantEdits;
    },
  ) => {
    const request = get(apiStateAtom).requests[requestId];
    if (!request) return;

    update(get, set, (draft) => {
      draft.requests[requestId].grantsStatus = statuses.pending;
      draft.requests[requestId].grantsErrors = undefined;
    });

    const grant: Record<string, string | number | boolean | null> = {};
    for (const field of editableGrantFields()) {
      if (!(field in values)) continue;
      grant[field] = normalizeGrantValue(field, values[field]);
    }

    const data = {
      requestId,
      grants: [grant],
      authenticity_token: getAuthToken(),
    };

    const res = await fetch(get(routesAtom).projects_save_grants_path(), {
      method: "POST",
      body: JSON.stringify(data),
      headers: { "Content-Type": "application/json" },
    });

    if (res.status == 200) {
      // In the background, so the user stays where they are (addProject()
      // keeps the project's tab and request) and sees the saved message - and
      // any reminder about the project's other requests, see Grants.tsx -
      // under the grant they just added.
      await set(fetchProjectsListAtom, username, { background: true });
      update(get, set, (draft) => {
        const draftRequest = draft.requests[requestId];
        if (draftRequest) draftRequest.grantsStatus = statuses.success;
      });
      return;
    }

    let errors: string[] = [];
    try {
      const body = await res.json();
      errors = body.errors;
    } catch {
      errors = ["Unable to save changes"];
    }
    update(get, set, (draft) => {
      draft.requests[requestId].grantsErrors = errors;
      draft.requests[requestId].grantsStatus = statuses.error;
    });
  },
);

// Submits a POST to a server action (e.g. renewing or upgrading a request)
// that responds with a redirect, and follows the browser there. Unlike
// deleteActionAtom, the target isn't a JSON API the SPA can apply to its own
// state - it's a full page (the new request's edit form, or an error flash)
// - so navigation is the correct outcome rather than an in-place update.
export const submitPostAtom = atom(null, async (_get, _set, url: string) => {
  const res = await fetch(url, {
    body: `authenticity_token=${encodeURIComponent(getAuthToken())}`,
    headers: { "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8" },
    method: "POST",
  });
  if (res.ok) window.location.href = res.url;
});

export const saveResourcesAtom = atom(null, async (get, set, { requestId }: { requestId: number }) => {
  const request = get(apiStateAtom).requests[requestId];

  // Mark the save pending *before* the request goes out. Otherwise the modal's
  // Submit button stays live for the whole round trip, and every extra click
  // POSTs another exchange action (exchangeActionId is still null until the
  // first response arrives). The modal stays open, showing its own
  // "Submitting..." state, until the response below closes it. Bail out if a
  // save is already in flight.
  if (request.exchangeStatus == statuses.pending) return;
  update(get, set, (draft) => {
    draft.requests[requestId].exchangeStatus = statuses.pending;
  });

  const requested_resources: Record<string, any> = {};
  const resource_attributes: Record<string, any> = {};

  for (const { allocated, isFake, questions, requested, resourceId } of request.resources)
    if (requested != allocated && !isFake) {
      requested_resources[resourceId] = {
        resource_id: resourceId,
        requested: 1,
        amount: requested - allocated,
      };
      for (const { attributes, values, fieldType } of questions || []) {
        if (values.length) {
          const attrId = attributes[0].resourceAttributeId;
          const isIdField = ["drop_down", "single_sel", "multi_sel"].includes(fieldType);
          const isMulti = fieldType == "multi_sel";
          const attrData: Record<string, any> = {
            resource_attribute_id: isMulti ? values : isIdField ? values[0] : attrId,
          };
          if (!isIdField) attrData.attribute_value = values[0];
          resource_attributes[attrId] = attrData;
        }
      }
    }

  const exchangeAction = request.allowedActions.Exchange;
  const exchangeActionSingle = Array.isArray(exchangeAction) ? exchangeAction[0] : exchangeAction;

  const data = {
    authenticity_token: getAuthToken(),
    request_action: {
      action_type: exchangeActionSingle?.name,
      user_comments: request.resourcesReason,
      resource_attributes,
    },
    requested_resources,
  };

  const routes = get(routesAtom);
  const url = request.exchangeActionId
    ? routes.request_action_path(request.requestId, request.exchangeActionId)
    : routes.request_actions_path(request.requestId);

  const res = await fetch(`${url}.json`, {
    body: JSON.stringify(data),
    headers: { "Content-Type": "application/json" },
    method: request.exchangeActionId ? "PUT" : "POST",
  });

  let errors: string[] = [];
  let actionId = null;
  try {
    const body = await res.json();
    errors = body.errors;
    actionId = body.actionId;
  } catch {
    errors = ["Unable to save exchange"];
    actionId = null;
  }

  update(get, set, (draft) => {
    const draftRequest = draft.requests[requestId];
    draftRequest.showResourcesModal = false;

    // Only overwrite the action id when the response actually carried one. A
    // failed save tells us nothing new about it (the `catch` above even forces
    // it to null), and a successful PUT needn't echo back the id it was given.
    // Assigning unconditionally lost the id of an *existing* action, so a
    // retry would POST a second action instead of PUTting the first - and
    // `exchangeActionId !== null` is also how the views decide whether there
    // is a previous exchange at all (see Resources.tsx, OverviewResources.tsx).
    if (actionId != null) draftRequest.exchangeActionId = actionId;

    if (res.status == 200) {
      draftRequest.exchangeActionEditable = false;
      draftRequest.exchangeErrors = [];
      draftRequest.exchangeStatus = statuses.success;
    } else {
      draftRequest.exchangeActionEditable = true;
      draftRequest.exchangeErrors = errors;
      draftRequest.exchangeStatus = statuses.error;
    }
  });
});

export const saveUsersAtom = atom(null, async (get, set, { grantNumber }: { grantNumber: string }) => {
  const state = get(apiStateAtom);
  const users = state.projects[grantNumber].users;

  update(get, set, (draft) => {
    draft.projects[grantNumber].usersStatus = statuses.pending;
    delete draft.projects[grantNumber].usersNotices;
  });

  // The xras API either expects nothing or the entire list of users and their
  // resource ids, even the ones that haven't changed. So only send the list if there
  // is a change *somewhere*.
  const resourceChanges =
    users.filter((user) => !arrayEquals(user.resourceIds, user.initialResourceIds) || user.isNew).length == 0
      ? []
      : users.map((user) => ({ username: user.username, resources: user.resourceIds }));

  const roleChanges = users
    .filter((user) => user.role != user.initialRole)
    .map((user) => ({
      username: user.username,
      role: xrasRolesMap[user.role],
      initialRole: xrasRolesMap[user.initialRole],
    }));

  const data = {
    grantNumber,
    resourceChanges,
    roleChanges,
    authenticity_token: getAuthToken(),
  };

  const res = await fetch(get(routesAtom).projects_save_users_path(), {
    method: "POST",
    body: JSON.stringify(data),
    headers: { "Content-Type": "application/json" },
  });

  if (res.status == 200) {
    // A successful save may carry `notices` - things the user should know
    // about changes that did go through, e.g. resources whose account changes
    // need staff action (xras_submit_nairr). ACCESS answers with an empty
    // body, which isn't JSON, so a parse failure just means no notices.
    let notices: string[] = [];
    try {
      const body = await res.json();
      if (Array.isArray(body?.notices)) notices = body.notices.map(String);
    } catch {
      notices = [];
    }
    update(get, set, (draft) => {
      if (notices.length) draft.projects[grantNumber].usersNotices = notices;
      draft.projects[grantNumber].users = draft.projects[grantNumber].users.map((user) => ({
        ...user,
        initialResourceIds: [...user.resourceIds],
        initialRole: user.role,
        hasChanges: false,
        isNew: false,
      }));
      draft.projects[grantNumber].usersStatus = statuses.success;
    });
    return;
  }

  let errors: string[] = [];
  try {
    const body = await res.json();
    errors = body.errors;
  } catch {
    errors = ["Unable to save changes"];
  }
  update(get, set, (draft) => {
    draft.projects[grantNumber].usersErrors = errors;
    draft.projects[grantNumber].usersStatus = statuses.error;
  });
});

// ---------------------------------------------------------------------------
// Sync actions (ported from apiSlice.js reducers)
// ---------------------------------------------------------------------------

export const addResourceAtom = atom(
  null,
  (get, set, { requestId, resourceId }: { requestId: number; resourceId: number }) => {
    update(get, set, (draft) => {
      addResourceAndDeps(resourceId, draft.requests[requestId]);
    });
  },
);

export const addUserAtom = atom(
  null,
  (get, set, { grantNumber, user }: { grantNumber: string; user: SearchedUser }) => {
    update(get, set, (draft) => {
      const project = draft.projects[grantNumber];
      const request = draft.requests[project.currentRequestId!];
      if (project.users.map(({ username }) => username).includes(user.username)) return;

      project.users.push({
        ...user,
        resourceIds: request.resources.filter(filterResource).map((resource) => resource.resourceId),
        resourceUsernames: {},
        resourceAccountPendingIds: [],
        resourceAccountInactiveIds: [],
        role: "user",
        initialResourceIds: [],
        initialRole: "user",
        hasChanges: true,
        isNew: true,
      });
      project.usersNewRowIndex = project.users.length - 1;
    });
  },
);

export const closeUsageDetailModalAtom = atom(null, (get, set, { requestId }: { requestId: number }) => {
  update(get, set, (draft) => {
    const request = draft.requests[requestId];
    request.usageDetail = null;
    request.usageDetailStatus = null;
  });
});

// Opening the modal clears any status left over from a previous edit, so a
// stale "saved"/"could not be saved" banner doesn't greet the next one.
export const editGrantAtom = atom(
  null,
  (get, set, { requestId, grantId }: { requestId: number; grantId: number }) => {
    update(get, set, (draft) => {
      const request = draft.requests[requestId];
      request.editGrantId = grantId;
      request.grantsErrors = undefined;
      request.grantsStatus = null;
    });
  },
);

export const closeGrantModalAtom = atom(null, (get, set, { requestId }: { requestId: number }) => {
  update(get, set, (draft) => {
    draft.requests[requestId].editGrantId = null;
  });
});

export const resetResourcesAtom = atom(null, (get, set, { requestId }: { requestId: number }) => {
  update(get, set, (draft) => {
    const request = draft.requests[requestId];
    request.resourcesReason = "";
    request.resources = request.resources
      .filter((resource) => resource.isCredit || resource.allocated)
      .map((resource) => ({ ...resource, requested: resource.allocated }));
  });
});

export const resetUsersAtom = atom(null, (get, set, { grantNumber }: { grantNumber: string }) => {
  update(get, set, (draft) => {
    const project = draft.projects[grantNumber];
    project.users = project.users
      .filter(({ isNew }) => !isNew)
      .map((user) => ({
        ...user,
        resourceIds: [...user.initialResourceIds],
        role: user.initialRole,
        hasChanges: false,
      }));
  });
});

export const setRequestAtom = atom(
  null,
  (get, set, { grantNumber, requestId }: { grantNumber: string; requestId: number }) => {
    update(get, set, (draft) => {
      const project = draft.projects[grantNumber];
      if (project) {
        project.selectedRequestId = requestId;
        if (project.tab == "users" && project.currentRequestId != project.selectedRequestId)
          project.tab = "overview";
      }
    });
  },
);

export const setResourceQuestionValuesAtom = atom(
  null,
  (
    get,
    set,
    {
      requestId,
      resourceId,
      attributeSetId,
      values,
    }: { requestId: number; resourceId: number; attributeSetId: number; values: (number | string)[] },
  ) => {
    update(get, set, (draft) => {
      const request = draft.requests[requestId];
      for (const resource of request.resources) {
        if (resource.resourceId == resourceId) {
          for (const question of resource.questions || []) {
            if (question.attributeSetId == attributeSetId) {
              question.values = values;
              break;
            }
          }
          break;
        }
      }
    });
  },
);

export const setResourceRequestAtom = atom(
  null,
  (get, set, { requestId, resourceId, requested }: { requestId: number; resourceId: number; requested: number }) => {
    update(get, set, (draft) => {
      const request = draft.requests[requestId];
      let credit: Draft<Resource> | undefined;
      let availableCredits = 0;

      for (const resource of request.resources) {
        if (resource.resourceId == resourceId) {
          resource.requested = requested;
          // If the user is requesting a change to the resource,
          // make sure required resources are present in the request.
          if (resource.requested != resource.allocated) addResourceAndDeps(resource.resourceId, request);
        }
        if (resource.isCredit) {
          credit = resource;
          availableCredits += resource.allocated * resource.exchangeRates.base.unitCost;
        } else {
          availableCredits -= getCost(resource, "difference");
        }
      }

      if (credit) credit.requested = roundNumber(availableCredits, credit.decimalPlaces, "floor");

      // A decommissioned resource's balance can only go down. Reported here
      // rather than by disabling the input so the user can see what they typed
      // and why it isn't allowed; Resources.tsx also blocks submission while
      // `exchangeErrors` is non-empty.
      const invalidResource = request.resources.find(
        (resource) => resource.negativeOnly && Number(resource.requested) > Number(resource.allocated),
      );

      if (invalidResource) {
        request.exchangeErrors = [
          `${invalidResource.name} is decommissioned. Its balance can only be decreased`,
        ];
        request.exchangeStatus = statuses.error;
      } else {
        request.exchangeErrors = [];

        // Only clear the status if *this* validation is what set it - a saved
        // or failed save status belongs to saveResourcesAtom.
        if (request.exchangeStatus === statuses.error) request.exchangeStatus = null;
      }
    });
  },
);

export const setResourcesReasonAtom = atom(
  null,
  (get, set, { requestId, reason }: { requestId: number; reason: string }) => {
    update(get, set, (draft) => {
      draft.requests[requestId].resourcesReason = reason;
    });
  },
);

export const setTabAtom = atom(null, (get, set, { grantNumber, tab }: { grantNumber: string; tab: string }) => {
  update(get, set, (draft) => {
    const project = draft.projects[grantNumber];
    if (project) project.tab = tab;
  });
});

export const setUserRoleAtom = atom(
  null,
  (get, set, { grantNumber, username, role }: { grantNumber: string; username: string; role: string }) => {
    update(get, set, (draft) => {
      const user = draft.projects[grantNumber].users.find((u) => u.username == username);
      if (!user) return;
      user.role = role;
      updateUserHasChanges(user);
    });
  },
);

export const toggleActionsModalAtom = atom(null, (get, set, { requestId }: { requestId: number }) => {
  update(get, set, (draft) => {
    draft.requests[requestId].showActionsModal = !draft.requests[requestId].showActionsModal;
  });
});

export const toggleAddGrantModalAtom = atom(null, (get, set, { requestId }: { requestId: number }) => {
  update(get, set, (draft) => {
    draft.requests[requestId].showAddGrantModal = !draft.requests[requestId].showAddGrantModal;
  });
});

export const toggleConfirmModalAtom = atom(null, (get, set, { requestId }: { requestId: number }) => {
  update(get, set, (draft) => {
    draft.requests[requestId].showConfirmModal = !draft.requests[requestId].showConfirmModal;
  });
});

export const toggleDeleteModalAtom = atom(
  null,
  (get, set, { requestId, actionId }: { requestId: number; actionId: number }) => {
    update(get, set, (draft) => {
      const requestAction = draft.requests[requestId].actions.find((a) => a.actionId == actionId);
      if (requestAction) requestAction.showDeleteModal = !requestAction.showDeleteModal;
    });
  },
);

export const toggleResourcesModalAtom = atom(null, (get, set, { requestId }: { requestId: number }) => {
  update(get, set, (draft) => {
    draft.requests[requestId].showResourcesModal = !draft.requests[requestId].showResourcesModal;
  });
});

export const toggleUsersResourcesAtom = atom(
  null,
  (
    get,
    set,
    {
      grantNumber,
      username,
      resourceId,
      checked,
    }: { grantNumber: string; username?: string | null; resourceId?: number | null; checked: boolean },
  ) => {
    update(get, set, (draft) => {
      const project = draft.projects[grantNumber];
      const request = draft.requests[project.currentRequestId!];
      const users = username ? [project.users.find((user) => user.username == username)!] : project.users;

      for (const user of users) {
        if (resourceId) {
          const idx = user.resourceIds.indexOf(resourceId);
          if (checked && idx == -1) {
            user.resourceIds.push(resourceId);
          } else if (!checked && idx >= 0) {
            user.resourceIds.splice(idx, 1);
          }
        } else {
          user.resourceIds = checked
            ? request.resources.filter(filterResource).map(({ resourceId }) => resourceId)
            : [];
        }
        updateUserHasChanges(user);
      }
    });
  },
);
