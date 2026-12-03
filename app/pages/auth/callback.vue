<script setup lang="ts">
// callback の共通ロジック/UI は @ippoan/auth-client の AuthCallback に集約済み
// (Refs ippoan/auth-worker#257、nuxt-trouble との相互コピーを 1 本化)
import { AuthCallback } from '@ippoan/auth-client'
import { takeLoginReturnPath } from '~/utils/login-return-path'

definePageMeta({ layout: 'auth' })

// 未ログインで開いたページ (auth.global が保存) へ戻す。無ければ /operations。
const redirectTo = import.meta.client
  ? takeLoginReturnPath(window.sessionStorage, '/operations')
  : '/operations'
</script>

<template>
  <AuthCallback :redirect-to="redirectTo" login-path="/login" />
</template>
