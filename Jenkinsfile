pipeline {

agent any

tools {
    nodejs "NodeJS"
}

environment {
    CI = "true"
    TEST_ENV = "dev"
    TEAMS_WEBHOOK = credentials('https://default9e37b9e905de4906b089536f196890.74.environment.api.powerplatform.com:443/powerautomate/automations/direct/workflows/442b3bdaa3a147aba2fb6be9a23732be/triggers/manual/paths/invoke?api-version=1&sp=%2Ftriggers%2Fmanual%2Frun&sv=1.0&sig=wmiEwQPkfgixnFSsrEyKDM_DcbpFxHtrO8slSXoBg1s')
}

stages {
    stage('Checkout') {
        steps {
            checkout scm
        }
    }

    stage('Install Dependencies') {
        steps {
            sh 'npm install'
            sh 'npx playwright install --with-deps'
        }
    }

    stage('Run Accessibility Tests') {
        parallel {
            stage('Chromium') {
                steps {
                    sh 'npx playwright test --project=chromium'
                }
            }

            stage('Firefox') {
                steps {
                    sh 'npx playwright test --project=firefox'
                }
            }

            stage('Webkit') {
                steps {
                    sh 'npx playwright test --project=webkit'
                }
            }
        }
    }

    stage('Accessibility Violation Summary') {
        steps {
            script {
                def totalViolations = sh(
                    script:
                    """
                    find reports -name "*.json" -exec cat {} \\; | grep '"id"' | wc -l
                    """,
                    returnStdout: true
                ).trim()

                env.TOTAL_VIOLATIONS = totalViolations
            }
        }
    }

    stage('Archive Reports') {
        steps {
            archiveArtifacts(
                artifacts: 'reports/**/*.*',
                fingerprint: true
            )

            archiveArtifacts(
                artifacts: 'playwright-report/**/*.*',
                fingerprint: true
            )
        }
    }
}

post {
    always {
        publishHTML([
            allowMissing: true,
            alwaysLinkToLastBuild: true,
            keepAll: true,
            reportDir: 'playwright-report',
            reportFiles: 'index.html',
            reportName: 'Playwright Accessibility Report'
        ])
    }

    success {

        office365ConnectorSend(
            webhookUrl: "${TEAMS_WEBHOOK}",
            status: 'Success',
            message: """
            SUCCESS: DEV Accessibility Automation Passed
            Environment: DEV
            Job: ${JOB_NAME}
            Build Number: #${BUILD_NUMBER}
            Total Accessibility Violations: ${TOTAL_VIOLATIONS}
            Build URL: ${BUILD_URL}
            """
        )
    }

    failure {

        office365ConnectorSend(
            webhookUrl:"${TEAMS_WEBHOOK}",
            status:'Failed',
            message:"""
            FAILED: DEV Accessibility Automation Failed
            Environment: DEV
            Job: ${JOB_NAME}
            Build Number: #${BUILD_NUMBER}
            Total Accessibility Violations: ${TOTAL_VIOLATIONS}
            Build URL: ${BUILD_URL}
            """
        )
    }
}
}
