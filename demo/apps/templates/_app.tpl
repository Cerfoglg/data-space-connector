{{- /*
One of the services. Call it with (dict "root" $ "name" ... "main" ...), where "main" is the file to
run. "web" true is for the ones with web pages, "serviceAccount" for the ones that use Kubernetes.
*/ -}}
{{- define "app.deployment" -}}
apiVersion: apps/v1
kind: Deployment
metadata:
  name: {{ .name }}
spec:
  replicas: 1
  # sessions live in memory, so two copies would not know each other's
  strategy:
    type: Recreate
  selector:
    matchLabels:
      app: {{ .name }}
  template:
    metadata:
      labels:
        app: {{ .name }}
      annotations:
        checksum/sources: {{ include (print .root.Template.BasePath "/sources.yaml") .root | sha256sum }}
    spec:
      {{- if .serviceAccount }}
      serviceAccountName: {{ .serviceAccount }}
      {{- end }}
      automountServiceAccountToken: {{ not (empty .serviceAccount) }}
      terminationGracePeriodSeconds: 5
      securityContext:
        runAsNonRoot: true
        runAsUser: 1000
        runAsGroup: 1000
        seccompProfile:
          type: RuntimeDefault
      containers:
        - name: {{ .name }}
          image: {{ .root.Values.image }}
          command: ["node", "/app/{{ .main }}"]
          {{- if .web }}
          ports:
            - name: http
              containerPort: 3000
          readinessProbe:
            httpGet:
              path: /health
              port: http
            periodSeconds: 3
          livenessProbe:
            httpGet:
              path: /health
              port: http
            initialDelaySeconds: 15
          {{- end }}
          env:
            - name: DEMO_DOMAIN
              value: {{ required "domain is required" .root.Values.domain }}
          resources:
            requests:
              cpu: 20m
              memory: 64Mi
            limits:
              memory: 256Mi
          securityContext:
            allowPrivilegeEscalation: false
            readOnlyRootFilesystem: true
            capabilities:
              drop: ["ALL"]
          volumeMounts:
            - name: sources
              mountPath: /app
              readOnly: true
      volumes:
        - name: sources
          configMap:
            name: sources
            items:
              {{- range $path, $_ := .root.Files.Glob "src/**.{js,json,svg,woff2}" }}
              - key: {{ $path | trimPrefix "src/" | replace "/" "." }}
                path: {{ $path | trimPrefix "src/" }}
              {{- end }}
{{- end }}
