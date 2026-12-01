'use client'

import { useUser } from '@clerk/nextjs'
import posthog from 'posthog-js'
import { useEffect } from 'react'

import {
  captureClient,
  identifyUserClient,
  resetIfIdentifiedClient,
} from '@/lib/telemetry/posthog-client'
import { sendGaEvent, sendGaSignUpFromServer } from '@/lib/telemetry/ga-client'
import { isGaPublicPagesOnly } from '@/lib/telemetry/ga-config'
import {
  cleanSignupAttribution,
  readHeardAboutAnswer,
  readStoredSignupAttribution,
} from '@/lib/signup/heard-about'

const SIGNUP_COMPLETED_GUARD_KEY_PREFIX = 'hermes:signup_completed:'
const SIGNUP_RECENCY_WINDOW_MS = 60 * 60 * 1000 // 1 hour
const SIGNUP_FIRST_SESSION_DELTA_MS = 5 * 60 * 1000 // 5 minutes
const signupCompletedEmittedUserIds = new Set<string>()

type ClerkSignupUser = {
  id: string
  createdAt: Date | null
  lastSignInAt: Date | null
  unsafeMetadata?: unknown
  externalAccounts?: ReadonlyArray<{ provider?: string | null }> | null
  primaryEmailAddress?: unknown
}

function isFreshClerkSignup(user: ClerkSignupUser): boolean {
  const createdAt = user.createdAt?.getTime()
  if (!createdAt) return false
  if (Date.now() - createdAt > SIGNUP_RECENCY_WINDOW_MS) return false
  const lastSignInAt = user.lastSignInAt?.getTime()
  return (
    lastSignInAt == null ||
    Math.abs(lastSignInAt - createdAt) <= SIGNUP_FIRST_SESSION_DELTA_MS
  )
}

function readSignupAttributionForEvent(unsafeMetadata: unknown): Record<string, string> {
  const stored = readStoredSignupAttribution()
  if (Object.keys(stored).length > 0) return stored
  return cleanSignupAttribution(
    (unsafeMetadata as { signup_attribution?: unknown } | null | undefined)?.signup_attribution
  )
}

function signupMethod(user: ClerkSignupUser): string {
  const provider = user.externalAccounts?.find((account) => typeof account?.provider === 'string')?.provider
  if (provider) return provider.replace(/^oauth_/, '')
  return user.primaryEmailAddress ? 'email' : 'clerk'
}

function maybeCaptureSignupCompleted(user: ClerkSignupUser): void {
  if (!isFreshClerkSignup(user)) return
  if (signupCompletedEmittedUserIds.has(user.id)) return
  const guardKey = SIGNUP_COMPLETED_GUARD_KEY_PREFIX + user.id
  try {
    if (window.localStorage.getItem(guardKey)) return
  } catch {
    // localStorage unavailable — in-memory set still prevents duplicate emits.
  }
  signupCompletedEmittedUserIds.add(user.id)
  try {
    window.localStorage.setItem(guardKey, String(Date.now()))
  } catch {
    // Best-effort.
  }
  const heardAbout = readHeardAboutAnswer(user.unsafeMetadata)
  const method = signupMethod(user)
  captureClient('signup_completed', {
    ...readSignupAttributionForEvent(user.unsafeMetadata),
    ...(heardAbout ?? {}),
    signup_method: method,
    signup_created_at: user.createdAt ? user.createdAt.toISOString() : null,
    ...(heardAbout ? { $set_once: heardAbout } : {}),
  })
  if (isGaPublicPagesOnly()) {
    sendGaSignUpFromServer()
    return
  }
  sendGaEvent('sign_up', {
    method,
    ...(heardAbout ? { heard_about: heardAbout.heard_about } : {}),
  })
}

export function PostHogIdentify() {
  const { isLoaded, isSignedIn, user } = useUser()

  useEffect(() => {
    if (!isLoaded || !posthog) return
    if (isSignedIn && user) {
      identifyUserClient(user.id, {
        email: user.primaryEmailAddress?.emailAddress,
        name: user.fullName,
      })
      maybeCaptureSignupCompleted(user)
    } else if (!isSignedIn) {
      resetIfIdentifiedClient()
    }
  }, [isLoaded, isSignedIn, user])

  return null
}
