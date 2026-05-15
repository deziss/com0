{{/* Standard fully-qualified name + labels — used by every template. */}}

{{- define "com0.fullname" -}}
{{- $name := default .Chart.Name .Values.nameOverride -}}
{{- if .Values.fullnameOverride -}}
{{- .Values.fullnameOverride | trunc 63 | trimSuffix "-" -}}
{{- else -}}
{{- printf "%s-%s" .Release.Name $name | trunc 63 | trimSuffix "-" -}}
{{- end -}}
{{- end -}}

{{- define "com0.labels" -}}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" }}
app.kubernetes.io/name: {{ .Chart.Name }}
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
com0.dev/region: {{ .Values.global.region | quote }}
com0.dev/deploy-mode: {{ .Values.global.deployMode | quote }}
{{- end -}}

{{- define "com0.selectorLabels" -}}
app.kubernetes.io/name: {{ .Chart.Name }}
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/component: {{ .component }}
{{- end -}}

{{- define "com0.image" -}}
{{- $registry := .Values.global.imageRegistry -}}
{{- $repo := .image.repository -}}
{{- $tag := default .Chart.AppVersion .image.tag -}}
{{- if hasPrefix "ghcr.io" $repo -}}
{{- printf "%s:%s" $repo $tag -}}
{{- else -}}
{{- printf "%s/%s:%s" $registry $repo $tag -}}
{{- end -}}
{{- end -}}

{{/*
Common labels — used by NetworkPolicies + cross-cutting templates that
don't have a single component to scope to.
*/}}
{{- define "com0.commonLabels" -}}
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
com0.dev/deploy-mode: {{ .Values.global.deployMode | quote }}
{{- end -}}

{{/*
Pod-level securityContext for production. Locked-down by default in
hardened mode: nonRoot user, read-only root FS, no caps, seccomp
RuntimeDefault, drop ALL caps. Dev mode emits an empty block so initContainers
that touch /tmp etc still work.

Pulled in by every Deployment template:

  spec:
    template:
      spec:
{{`{{- include "com0.podSecurityContext" . | nindent 8 }}`}}

The container-level context is rendered separately by `com0.containerSecurityContext`.
*/}}
{{- define "com0.podSecurityContext" -}}
{{- if .Values.security.hardened -}}
securityContext:
  runAsNonRoot: true
  runAsUser: 65532
  runAsGroup: 65532
  fsGroup: 65532
  fsGroupChangePolicy: OnRootMismatch
  seccompProfile:
    type: RuntimeDefault
{{- else -}}
securityContext: {}
{{- end -}}
{{- end -}}

{{- define "com0.containerSecurityContext" -}}
{{- if .Values.security.hardened -}}
securityContext:
  allowPrivilegeEscalation: false
  privileged: false
  readOnlyRootFilesystem: true
  runAsNonRoot: true
  runAsUser: 65532
  capabilities:
    drop: [ALL]
{{- else -}}
securityContext: {}
{{- end -}}
{{- end -}}

{{/*
Topology spread — keeps replicas across zones so a single AZ outage
does not take the whole tier down. Used by every multi-replica
Deployment.
*/}}
{{- define "com0.topologySpread" -}}
{{- if .Values.security.topologySpread.enabled -}}
topologySpreadConstraints:
  - maxSkew: 1
    topologyKey: topology.kubernetes.io/zone
    whenUnsatisfiable: ScheduleAnyway
    labelSelector:
      matchLabels:
        app.kubernetes.io/name: {{ .component }}
        app.kubernetes.io/instance: {{ .Release.Name }}
{{- end -}}
{{- end -}}
