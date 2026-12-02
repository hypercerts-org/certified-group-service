@needs-rbac-accounts
Feature: Membership badges
  The group service publishes membership as app.certified.badge.* records in the
  group's own repo, written with the group's stored credentials: one badge
  definition per group (badgeType "membership") and one award per membership
  period. Removing a member ends their award (validUntil); removing with
  eraseHistory deletes it. The group setting membershipVisibility (public,
  memberChoice, none) decides whether awards are written.

  Records are read back from the group's PDS with plain, unauthenticated
  com.atproto.repo.getRecord, as any client would. The suite re-imports the same
  account each run and destroy leaves badge records behind, so steps follow the
  award the service tracks (member.list membershipAward) rather than scanning
  the repo. The service writes badge records in the background after it has
  answered, so record steps poll until the record appears or changes. Uses the
  supported targeting form (aud = the service DID, explicit repo). The Background re-seeds the admin and member and resets the visibility
  to public, so scenarios that remove the member or change the setting are safe.

  Background:
    Given the CGS environment is running
    And the test accounts are resolved
    And the owner has seeded the admin and member accounts
    And the owner has set the membership visibility to "public"

  # --- settings ---

  Scenario: Any member can read the group settings
    When the member reads the group settings
    Then the response status is 200
    And the settings response membershipVisibility is "public"

  Scenario: A plain member cannot change the settings
    When the member sets the membership visibility to "none"
    Then the response status is 403
    And the response error is "Forbidden"

  Scenario: An unknown visibility is rejected
    When the owner sets the membership visibility to "secret"
    Then the response status is 400
    And the response error is "InvalidMembershipVisibility"

  # --- records ---

  Scenario: The group's repo holds the membership badge definition
    Then the group's repo has a membership badge definition issued by the group

  Scenario: Every member has an open award, listed on member.list
    Then the group's repo has an open membership award for the member
    And the group's repo has an open membership award for the owner
    When the owner lists the members with an explicit repo
    Then the response status is 200
    And the member list shows the member's open award

  Scenario: Changing a role rewrites the note on the same award
    When the owner sets the member's role to "admin"
    Then the response status is 200
    And the member's open award note is "admin"
    When the owner sets the member's role to "member"
    Then the response status is 200
    And the member's open award has no note

  Scenario: Removing a member ends their award and keeps it as history
    When the owner removes the member
    Then the response status is 200
    And the member has no tracked membership award
    And the member's removed award has ended

  Scenario: Removing a member with eraseHistory deletes their awards
    When the owner removes the member, erasing history
    Then the response status is 200
    And the member's removed award is gone

  Scenario: A member leaving on their own cannot erase their history
    When the member removes themselves, erasing history
    Then the response status is 403
    And the response error is "Forbidden"

  Scenario: An owner can erase the history of a member who already left
    When the owner removes the member
    Then the response status is 200
    And the member's removed award has ended
    When the owner erases the former member's history
    Then the response status is 200
    And the member's removed award is gone

  # --- reserved records ---

  Scenario: A member cannot forge a membership award through the generic record endpoint
    When the member tries to create an award citing the group's membership definition
    Then the response status is 403
    And the response error is "ReservedRecord"

  # --- visibility none ---

  Scenario: With visibility none a new member gets no award; switching back backfills
    When the owner removes the member, erasing history
    And the owner sets the membership visibility to "none"
    Then the response status is 200
    When the owner has seeded the admin and member accounts
    Then the member has no tracked membership award
    When the owner sets the membership visibility to "public"
    Then the response status is 200
    And the group's repo has an open membership award for the member
