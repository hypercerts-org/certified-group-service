/**
 * Steps for membership-badges.feature (TECH-959). Group-scoped calls use the
 * supported targeting form: aud = the SERVICE DID, group named by `repo`
 * (querystring for queries, body for procedures). Badge records are read back
 * from the group's PDS with unauthenticated com.atproto.repo.getRecord, the way
 * any client reads them.
 *
 * The suite re-imports the same account every run, and destroy leaves badge
 * records in its repo, so the repo holds awards from earlier runs that this
 * run's group does not know about. Steps therefore never scan the repo for "the
 * member's award": they take the award the service tracks — the
 * `membershipAward` strong ref on member.list — and read that exact record.
 *
 * The service writes badge records in the background, after the response, so
 * every step that expects a record to have appeared or changed polls for it
 * (`eventually`) instead of reading once.
 */
import { Given, When, Then } from '@cucumber/cucumber'
import { strict as assert } from 'node:assert'
import type { CgsWorld } from '../support/world.js'
import { mintServiceAuth, callXrpc, resolveAccount, idResolver } from '../support/cgs.js'

const SETTINGS_GET = 'app.certified.group.settings.get'
const SETTINGS_SET = 'app.certified.group.settings.set'
const MEMBER_LIST = 'app.certified.group.member.list'
const MEMBER_REMOVE = 'app.certified.group.member.remove'
const ROLE_SET = 'app.certified.group.role.set'
const CREATE_RECORD = 'app.certified.group.repo.createRecord'
const DEFINITION = 'app.certified.badge.definition'
const AWARD = 'app.certified.badge.award'
const DEFINITION_RKEY = '2222222222222'

/** How long a background badge write may take to show up in the group's repo. */
const BADGE_WRITE_TIMEOUT_MS = 20_000
const POLL_INTERVAL_MS = 250

/**
 * Retry `check` until it stops throwing or the time is up; rethrow its last
 * error then. For records the service writes after it has answered.
 */
async function eventually<T>(check: () => Promise<T>): Promise<T> {
  const deadline = Date.now() + BADGE_WRITE_TIMEOUT_MS
  for (;;) {
    try {
      return await check()
    } catch (err) {
      if (Date.now() >= deadline) throw err
      await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS))
    }
  }
}

type Role = 'owner' | 'member'

interface RepoRecord {
  uri: string
  cid: string
  value: Record<string, unknown>
}

interface ListedMember {
  did: string
  membershipAward?: { uri: string; cid: string }
}

function credsOf(world: CgsWorld, role: Role) {
  return role === 'owner'
    ? { identifier: world.env.ownerIdentifier, password: world.env.ownerPassword }
    : { identifier: world.env.memberIdentifier, password: world.env.memberPassword }
}

/** Call a group-scoped method on the supported path as `role`. */
async function call(
  world: CgsWorld,
  role: Role,
  nsid: string,
  opts: { body?: Record<string, unknown>; method?: 'GET' | 'POST' } = {},
) {
  const token = await mintServiceAuth({ ...credsOf(world, role), aud: world.serviceDid, lxm: nsid })
  const method = opts.method ?? 'POST'
  await callXrpc(world, {
    cgsUrl: world.env.cgsUrl,
    nsid,
    token,
    method,
    ...(method === 'GET'
      ? { repo: world.groupDid }
      : { body: { repo: world.groupDid, ...opts.body } }),
  })
}

/**
 * The award the service tracks for `did`, from member.list. Uses a scratch sink
 * so the scenario's last response is left alone.
 */
async function trackedAward(world: CgsWorld, did: string) {
  const token = await mintServiceAuth({
    ...credsOf(world, 'owner'),
    aud: world.serviceDid,
    lxm: MEMBER_LIST,
  })
  const sink: { lastHttpStatus?: number; lastHttpJson?: Record<string, unknown> } = {}
  await callXrpc(sink, {
    cgsUrl: world.env.cgsUrl,
    nsid: MEMBER_LIST,
    token,
    method: 'GET',
    repo: world.groupDid,
  })
  assert.equal(sink.lastHttpStatus, 200, 'member.list failed')
  const members = (sink.lastHttpJson?.members ?? []) as ListedMember[]
  return members.find((m) => m.did === did)?.membershipAward
}

/** Read one record from the group's PDS; undefined when it does not exist. */
async function getRecord(world: CgsWorld, uri: string): Promise<RepoRecord | undefined> {
  const [, , repo, collection, rkey] = uri.split('/')
  const { pds } = await resolveAccount(idResolver, repo)
  const url = new URL('/xrpc/com.atproto.repo.getRecord', pds)
  url.searchParams.set('repo', repo)
  url.searchParams.set('collection', collection)
  url.searchParams.set('rkey', rkey)
  const res = await fetch(url)
  if (res.status === 400) {
    const body = (await res.json()) as { error?: string }
    if (body.error === 'RecordNotFound') return undefined
  }
  assert.equal(res.status, 200, `getRecord ${uri} failed: ${res.status}`)
  return (await res.json()) as RepoRecord
}

/** The tracked open award of `did`, read from the PDS and checked to be open. */
async function openAwardFor(world: CgsWorld, did: string): Promise<RepoRecord> {
  const ref = await trackedAward(world, did)
  assert.ok(ref, `member.list shows no membership award for ${did}`)
  const record = await getRecord(world, ref.uri)
  assert.ok(record, `award ${ref.uri} is not in the group's repo`)
  assert.equal(record.cid, ref.cid, 'member.list cid does not match the record')
  assert.equal(record.value.validUntil, undefined, 'expected the award to be open')
  const subject = record.value.subject as { did?: string }
  assert.equal(subject.did, did)
  return record
}

async function rememberMemberAward(world: CgsWorld) {
  const ref = await eventually(async () => {
    const tracked = await trackedAward(world, world.memberDid!)
    assert.ok(tracked, 'expected the member to have an award before removal')
    return tracked
  })
  world.memberAwardUri = ref.uri
}

// --- settings ---

Given(
  'the owner has set the membership visibility to {string}',
  async function (this: CgsWorld, value: string) {
    await call(this, 'owner', SETTINGS_SET, { body: { membershipVisibility: value } })
    assert.equal(this.lastHttpStatus, 200, `settings.set failed: ${this.lastHttpBody}`)
  },
)

When(
  'the owner sets the membership visibility to {string}',
  async function (this: CgsWorld, value: string) {
    await call(this, 'owner', SETTINGS_SET, { body: { membershipVisibility: value } })
  },
)

When(
  'the member sets the membership visibility to {string}',
  async function (this: CgsWorld, value: string) {
    await call(this, 'member', SETTINGS_SET, { body: { membershipVisibility: value } })
  },
)

When('the member reads the group settings', async function (this: CgsWorld) {
  await call(this, 'member', SETTINGS_GET, { method: 'GET' })
})

Then(
  'the settings response membershipVisibility is {string}',
  function (this: CgsWorld, expected: string) {
    assert.equal(this.lastHttpJson?.membershipVisibility, expected)
  },
)

// --- membership changes ---

When("the owner sets the member's role to {string}", async function (this: CgsWorld, role: string) {
  await call(this, 'owner', ROLE_SET, { body: { memberDid: this.memberDid, role } })
})

When('the owner removes the member', async function (this: CgsWorld) {
  await rememberMemberAward(this)
  await call(this, 'owner', MEMBER_REMOVE, { body: { memberDid: this.memberDid } })
})

When('the owner removes the member, erasing history', async function (this: CgsWorld) {
  await rememberMemberAward(this)
  await call(this, 'owner', MEMBER_REMOVE, {
    body: { memberDid: this.memberDid, eraseHistory: true },
  })
})

When('the member removes themselves, erasing history', async function (this: CgsWorld) {
  await call(this, 'member', MEMBER_REMOVE, {
    body: { memberDid: this.memberDid, eraseHistory: true },
  })
})

When('the owner lists the members with an explicit repo', async function (this: CgsWorld) {
  await call(this, 'owner', MEMBER_LIST, { method: 'GET' })
})

When("the owner erases the former member's history", async function (this: CgsWorld) {
  await call(this, 'owner', MEMBER_REMOVE, {
    body: { memberDid: this.memberDid, eraseHistory: true },
  })
})

When(
  "the member tries to create an award citing the group's membership definition",
  async function (this: CgsWorld) {
    const definitionUri = `at://${this.groupDid}/${DEFINITION}/${DEFINITION_RKEY}`
    const definition = await eventually(async () => {
      const record = await getRecord(this, definitionUri)
      assert.ok(record, 'expected the membership badge definition at its fixed key')
      return record
    })
    await call(this, 'member', CREATE_RECORD, {
      body: {
        collection: AWARD,
        record: {
          $type: AWARD,
          badge: { uri: definitionUri, cid: definition.cid },
          subject: { $type: 'app.certified.defs#did', did: this.memberDid },
          note: 'owner',
          createdAt: new Date().toISOString(),
        },
      },
    })
  },
)

// --- records ---

Then(
  "the group's repo has a membership badge definition issued by the group",
  async function (this: CgsWorld) {
    await eventually(async () => {
      const definition = await getRecord(
        this,
        `at://${this.groupDid}/${DEFINITION}/${DEFINITION_RKEY}`,
      )
      assert.ok(definition, 'expected the membership badge definition at its fixed key')
      assert.equal(definition.value.badgeType, 'membership')
      assert.deepEqual(definition.value.allowedIssuers, [
        { $type: 'app.certified.defs#did', did: this.groupDid },
      ])
    })
  },
)

Then(
  "the group's repo has an open membership award for the member",
  async function (this: CgsWorld) {
    await eventually(async () => {
      const award = await openAwardFor(this, this.memberDid!)
      const badge = award.value.badge as { uri: string }
      assert.equal(badge.uri, `at://${this.groupDid}/${DEFINITION}/${DEFINITION_RKEY}`)
    })
  },
)

Then(
  "the group's repo has an open membership award for the owner",
  async function (this: CgsWorld) {
    await eventually(async () => {
      const award = await openAwardFor(this, this.ownerDid!)
      assert.equal(award.value.note, 'owner')
    })
  },
)

Then('the member has no tracked membership award', async function (this: CgsWorld) {
  assert.equal(await trackedAward(this, this.memberDid!), undefined)
})

Then("the member's removed award has ended", async function (this: CgsWorld) {
  await eventually(async () => {
    const award = await getRecord(this, this.memberAwardUri!)
    assert.ok(award, 'expected the ended award to remain in the repo')
    assert.equal(typeof award.value.validUntil, 'string')
  })
})

Then("the member's removed award is gone", async function (this: CgsWorld) {
  await eventually(async () => {
    assert.equal(await getRecord(this, this.memberAwardUri!), undefined)
  })
})

Then("the member's open award note is {string}", async function (this: CgsWorld, note: string) {
  await eventually(async () => {
    const award = await openAwardFor(this, this.memberDid!)
    assert.equal(award.value.note, note)
  })
})

Then("the member's open award has no note", async function (this: CgsWorld) {
  await eventually(async () => {
    const award = await openAwardFor(this, this.memberDid!)
    assert.equal(award.value.note, undefined)
  })
})

Then("the member list shows the member's open award", async function (this: CgsWorld) {
  const members = (this.lastHttpJson?.members ?? []) as ListedMember[]
  const entry = members.find((m) => m.did === this.memberDid)
  assert.ok(entry?.membershipAward, 'expected membershipAward on the member')
  const record = await getRecord(this, entry.membershipAward.uri)
  assert.equal(record?.cid, entry.membershipAward.cid)
})
