package org.fiware.dataspace.it.components;

import com.fasterxml.jackson.annotation.JsonInclude;
import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import io.cucumber.java.After;
import io.cucumber.java.Before;
import io.cucumber.java.en.Given;
import io.cucumber.java.en.Then;
import io.cucumber.java.en.When;
import jakarta.ws.rs.core.MediaType;
import lombok.extern.slf4j.Slf4j;
import okhttp3.*;
import org.apache.http.HttpStatus;
import org.awaitility.Awaitility;
import org.bouncycastle.jce.provider.BouncyCastleProvider;
import org.fiware.dataspace.it.components.model.*;
import org.fiware.dataspace.tmf.model.*;
import org.keycloak.common.crypto.CryptoIntegration;
import org.opentest4j.AssertionFailedError;

import java.io.IOException;
import java.io.InputStream;
import java.net.URI;
import java.security.Security;
import java.time.Duration;
import java.util.*;

import static org.fiware.dataspace.it.components.FancyMarketplaceEnvironment.OPERATOR_USER_NAME;
import static org.fiware.dataspace.it.components.FancyMarketplaceEnvironment.TEST_USER_NAME;
import static org.fiware.dataspace.it.components.MPOperationsEnvironment.PROVIDER_PAP_ADDRESS;
import static org.fiware.dataspace.it.components.MPOperationsEnvironment.TMF_DIRECT_ADDRESS;
import static org.junit.jupiter.api.Assertions.*;

/**
 * @author <a href="https://github.com/wistefan">Stefan Wiedemann</a>
 */
@Slf4j
public class StandardStepDefinitions extends StepDefintions {

    private static final String USER_CREDENTIAL = "user-credential";
    /**
     * JWT-form automation fixture mirroring the LegalPersonCredential and READER claims carried by
     * the Android Wallet's binding-required marketplace-user-sd credential. The real dc+sd-jwt
     * FRONTEND_V2 presentation remains a manual phone acceptance test.
     */
    private static final String LEGAL_PERSON_CREDENTIAL = "legal-person-credential";
    private static final String OPERATOR_CREDENTIAL = "operator-credential";
    private static final String DEFAULT_SCOPE = "default";
    private static final String LEGAL_SCOPE = "legal";
    private static final String OPERATOR_SCOPE = "operator";
    private static final String GRANT_TYPE_VP_TOKEN = "vp_token";
    private static final String RESPONSE_TYPE_DIRECT_POST = "direct_post";
    private static final String ENERGY_REPORT_ENTITY_ID = "urn:ngsi-ld:EnergyReport:fms-1";
    private static final String MARKETPLACE_ADDRESS = "https://marketplace.127.0.0.1.nip.io";
    private static final String ENERGY_PORTAL_ADDRESS = "https://energy-insights.127.0.0.1.nip.io";
    private static final String ENERGY_PORTAL_PRODUCT_SPEC_NAME = "M&P Energy Insights Portal";
    private static final String ENERGY_PORTAL_OFFERING_NAME = "M&P Energy Insights Portal Access";
    private static final String ENERGY_PORTAL_POLICY_ID = "https://mp-operation.org/policy/common/energy-insights-portal";
    /** Must match the case-sensitive roles.seller value exposed by the Marketplace /config endpoint. */
    private static final String MARKETPLACE_SELLER_ROLE = "seller";
    /**
     * Entity ID for the small K8S cluster created during marketplace tests.
     */
    private static final String K8S_CLUSTER_ENTITY_ID = "urn:ngsi-ld:K8SCluster:fancy-marketplace";
    /**
     * Entity ID for a larger K8S cluster used to test size restrictions.
     */
    private static final String K8S_CLUSTER_BIG_ENTITY_ID = "urn:ngsi-ld:K8SCluster:fancy-marketplace-big";
    /**
     * Schema location for the TMForum credential configuration characteristic.
     */
    private static final String CREDENTIALS_CONFIG_SCHEMA = "https://raw.githubusercontent.com/FIWARE/contract-management/refs/heads/main/schemas/credentials/credentialConfigCharacteristic.json";
    /**
     * Schema location for the TMForum ODRL policy configuration characteristic.
     */
    private static final String POLICY_CONFIG_SCHEMA = "https://raw.githubusercontent.com/FIWARE/contract-management/refs/heads/policy-support/schemas/odrl/policyCharacteristic.json";
    private static final String SMALL_POLICY_ID = "https://mp-operation.org/policy/common/k8s-small";
    private static final String FULL_POLICY_ID = "https://mp-operation.org/policy/common/k8s-full";
    private static final String AUTHORIZATION_POLICY_VALUE_TYPE = "authorizationPolicy";
    /**
     * Timeout in seconds for policy propagation to OPA via the PAP.
     */
    private static final int POLICY_PROPAGATION_TIMEOUT_SECONDS = 20;
    /**
     * Timeout in seconds for data access assertions that require async policy updates.
     */
    private static final int DATA_ACCESS_TIMEOUT_SECONDS = 20;
    /**
     * Timeout in seconds for order completion and contract management propagation.
     */
    private static final int ORDER_PROPAGATION_TIMEOUT_SECONDS = 60;

    private Wallet fancyMarketplaceEmployeeWallet;
    private OrganizationVO fancyMarketplaceRegistration;
    private String transferProcessId;
    /**
     * Stores the product specification ID for the Small K8S spec.
     */
    private String productSpecSmallId;
    /**
     * Stores the product specification ID for the Full K8S spec.
     */
    private String productSpecFullId;
    /**
     * Stores the service specification ID carrying the cluster policy.
     */
    private String serviceSpecId;
    /**
     * Stores the product specification ID composed of {@link #serviceSpecId}.
     */
    private String composedProductSpecId;
    /**
     * Stores the product specification ID for the Energy Insights Portal.
     */
    private String productSpecEnergyPortalId;
    /**
     * Stores the provider organization used as the Marketplace seller. The BAE cart groups items by
     * the ProductSpecification relatedParty whose role matches the runtime seller-role configuration.
     */
    private String providerMarketplaceOrganizationId;
    private List<String> createdPolicies = new ArrayList<>();
    private List<String> createdEntities = new ArrayList<>();

    /** Per-scenario crypto, wallet and mapper init; excludes consent/eidas because the mapper is JVM-global. */
    @Before(value = "not @consent and not @eidas", order = 0)
    public void initWallet() throws Exception {
        CryptoIntegration.init(this.getClass().getClassLoader());
        Security.addProvider(new BouncyCastleProvider());
        fancyMarketplaceEmployeeWallet = new Wallet();
        OBJECT_MAPPER.setSerializationInclusion(JsonInclude.Include.NON_EMPTY);
    }

    /**
     * Waits until the provider's Scorpio is ready, before {@link #setup()} uses it. Scorpio java-4.1.10 has a race:
     * an entity that arrives while Contract Management registers its subscriptions can fail the broker's event
     * handler with a ConcurrentModificationException. Scorpio then stays not ready until its liveness probe
     * restarts it, about three minutes after a fresh deployment has already been reported as ready.
     */
    @Before(value = "@local", order = 1)
    public void waitForBroker() {
        Awaitility.await("Scorpio should be ready")
                .atMost(Duration.ofMinutes(6))
                .pollInterval(Duration.ofSeconds(2))
                .ignoreExceptions()
                .until(() -> {
                    Request readinessRequest = new Request.Builder()
                            .get()
                            .url(MPOperationsEnvironment.SCORPIO_ADDRESS + "/q/health/ready")
                            .build();
                    try (Response readinessResponse = HTTP_CLIENT.newCall(readinessRequest).execute()) {
                        return readinessResponse.isSuccessful();
                    }
                });
    }

    /**
     * Wipes and re-seeds the provider (policies, entities, TM Forum, TIL). Consent and eidas rely on state this
     * removes (the facade's PAP policy and trusted issuers); eventing tests the registration Job's grants and the
     * {@code allowDataSpaceEvents} policy. The reference scenario's provider publishes none of the internal
     * endpoints this cleans up through. Those scenarios clean up their own fixtures.
     */
    @Before("not @consent and not @eidas and not @eventing and not @reference")
    public void setup() throws Exception {
        clean();
        prepareTil();
        // allow the verifier to fetch the new config
        Thread.sleep(3001);
    }


    public void clean() throws Exception {
        cleanUpPolicies();
        cleanUpEntities();
        cleanUpDcatCatalog();
        cleanUpTMForum();
        cleanUpTIL();
        cleanUpAgreements();
    }


    private void cleanUpDcatCatalog() throws Exception {
        Request catalogsRequest = new Request.Builder()
                .get()
                .url(MPOperationsEnvironment.RAINBOW_DIRECT_ADDRESS + "/api/v1/catalogs")
                .build();
        try (Response catalogsResponse = HTTP_CLIENT.newCall(catalogsRequest).execute()) {
            ResponseBody responseBody = catalogsResponse.body();
            if (responseBody == null || !catalogsResponse.isSuccessful()) {
                return;
            }
            String bodyString = responseBody.string();
            List<DcatCatalog> catalogs;
            try {
                catalogs = OBJECT_MAPPER.readValue(bodyString, new TypeReference<List<DcatCatalog>>() {
                });
            } catch (Exception e) {
                log.warn("Could not parse catalogs response (status={}): {}", catalogsResponse.code(), bodyString);
                return;
            }
            for (DcatCatalog dcat : catalogs) {
                Request deleteRequest = new Request.Builder()
                        .delete()
                        .url(MPOperationsEnvironment.RAINBOW_DIRECT_ADDRESS + "/api/v1/catalogs/" + dcat.getId())
                        .build();
                try (Response ignored = HTTP_CLIENT.newCall(deleteRequest).execute()) {
                }
            }
        }
    }

    private void cleanUpAgreements() throws Exception {
        Request agreementsRequest = new Request.Builder()
                .get()
                .url(MPOperationsEnvironment.RAINBOW_DIRECT_ADDRESS + "/api/v1/agreements")
                .build();
        try (Response agreementsResponse = HTTP_CLIENT.newCall(agreementsRequest).execute()) {
            ResponseBody responseBody = agreementsResponse.body();
            if (responseBody == null || !agreementsResponse.isSuccessful()) {
                return;
            }
            String bodyString = responseBody.string();
            List<Agreement> agreements;
            try {
                agreements = OBJECT_MAPPER.readValue(bodyString, new TypeReference<List<Agreement>>() {
                });
            } catch (Exception e) {
                log.warn("Could not parse agreements response (status={}): {}", agreementsResponse.code(), bodyString);
                return;
            }
            for (Agreement agreement : agreements) {
                Request deleteRequest = new Request.Builder()
                        .delete()
                        .url(MPOperationsEnvironment.RAINBOW_DIRECT_ADDRESS + "/api/v1/agreements/" + agreement.getAgreementId())
                        .build();
                try (Response ignored = HTTP_CLIENT.newCall(deleteRequest).execute()) {
                }
            }
        }
    }

    private void cleanUpCCS() throws Exception {

        Request getServicesRequest = new Request.Builder()
                .get()
                .url(MPOperationsEnvironment.CCS_DIRECT_ADDRESS + "/service")
                .build();
        List<String> serviceIds = new ArrayList<>();
        try (Response getServiceResponse = HTTP_CLIENT.newCall(getServicesRequest).execute()) {
            String servicesResponseBody = getServiceResponse.body().string();
            ServicesResponse servicesResponse = OBJECT_MAPPER.readValue(servicesResponseBody, ServicesResponse.class);
            servicesResponse.getServices()
                    .stream()
                    .map(ServiceConfig::getId)
                    .forEach(serviceIds::add);
        }
        serviceIds
                .forEach(id -> {
                    Request deletionRequest = new Request.Builder()
                            .delete()
                            .url(MPOperationsEnvironment.CCS_DIRECT_ADDRESS + "/service/" + id)
                            .build();
                    try (Response deletionResponse = HTTP_CLIENT.newCall(deletionRequest).execute()) {
                        log.debug("Deleted {} - code {}", id, deletionResponse.code());
                    } catch (IOException e) {
                        log.warn("Was not able to delete service {}", id);
                    }
                });
    }

    private void cleanUpTMForum() throws Exception {

        cleanUpTMForumResourceList(TMF_DIRECT_ADDRESS,
                "/tmf-api/productCatalogManagement/v4/productOffering", "Standard offerings");
        cleanUpTMForumResourceList(TMF_DIRECT_ADDRESS,
                "/tmf-api/productCatalogManagement/v4/productSpecification", "Standard specifications");
        cleanUpTMForumResourceList(TMF_DIRECT_ADDRESS,
                "/tmf-api/serviceCatalogManagement/v4/serviceSpecification", "Standard service specifications");
        cleanUpTMForumResourceList(TMF_DIRECT_ADDRESS,
                "/tmf-api/productOrderingManagement/v4/productOrder", "Standard orders");
        cleanUpTMForumResourceList(TMF_DIRECT_ADDRESS,
                "/tmf-api/accountManagement/v4/billingAccount", "Standard billing accounts");
        cleanUpTMForumResourceList(TMF_DIRECT_ADDRESS,
                "/tmf-api/agreementManagement/v4/agreement", "Standard agreements");
        cleanUpTMForumResourceList(TMF_DIRECT_ADDRESS,
                "/tmf-api/party/v4/organization", "Standard organizations");

    }

    /**
     * Removes the fixtures an {@code @eventing} scenario created: its own policies and the TM Forum
     * resources. Everything else on the provider belongs to the deployment and stays.
     */
    @After(value = "@eventing", order = DataSpaceEventingEnvironment.FIXTURE_CLEANUP_HOOK_ORDER)
    public void cleanUpEventingFixtures() throws Exception {
        for (String policyLocation : createdPolicies) {
            Request deleteRequest = new Request.Builder()
                    .delete()
                    .url(policyUrl(policyLocation))
                    .build();
            try (Response deleteResponse = HTTP_CLIENT.newCall(deleteRequest).execute()) {
                log.debug("Deleted policy {}: status={}", policyLocation, deleteResponse.code());
            }
        }
        createdPolicies.clear();
        cleanUpTMForum();
    }

    /** Resolves a PAP {@code Location} header, which may be absolute, a path or a bare policy id. */
    private static String policyUrl(String location) {
        if (location.startsWith("http")) {
            return location;
        }
        return PROVIDER_PAP_ADDRESS + (location.startsWith("/") ? location : "/policy/" + location);
    }

    private void cleanUpPolicies() throws Exception {
        super.cleanUpPolicies(PROVIDER_PAP_ADDRESS);
    }

    private static final List<String> WELL_KNOWN_ENTITY_IDS = List.of(
            K8S_CLUSTER_ENTITY_ID,
            K8S_CLUSTER_BIG_ENTITY_ID,
            ENERGY_REPORT_ENTITY_ID
    );

    private void cleanUpEntities() {
        Set<String> toDelete = new LinkedHashSet<>(WELL_KNOWN_ENTITY_IDS);
        toDelete.addAll(createdEntities);
        toDelete.forEach(this::deleteEntity);
    }

    /**
     * Deletes an entity from Scorpio by ID, ignoring errors (e.g., if it does not exist).
     *
     * @param entityId the NGSI-LD entity ID to delete
     */
    private void deleteEntity(String entityId) {
        Request deletionRequest = new Request.Builder()
                .url(MPOperationsEnvironment.SCORPIO_ADDRESS + "/ngsi-ld/v1/entities/" + entityId)
                .delete()
                .build();
        try (Response response = HTTP_CLIENT.newCall(deletionRequest).execute()) {
            // ignore result — entity may not exist
        } catch (IOException e) {
            log.warn("Was not able to delete entity {}.", entityId);
        }
    }

    @Given("M&P Operations is registered as a participant in the data space.")
    public void checkMPRegistered() throws Exception {
        Request didCheckRequest = new Request.Builder()
                .url(TrustAnchorEnvironment.TIR_ADDRESS + "/v4/issuers/" + MPOperationsEnvironment.PROVIDER_DID)
                .build();
        Response tirResponse = HTTP_CLIENT.newCall(didCheckRequest).execute();
        assertEquals(HttpStatus.SC_OK, tirResponse.code(), "The did should be registered at the trust-anchor.");
        tirResponse.body().close();
    }


    @Given("Fancy Marketplace is registered as a participant in the data space.")
    public void checkFMRegistered() throws Exception {
        Request didCheckRequest = new Request.Builder()
                .url(TrustAnchorEnvironment.TIR_ADDRESS + "/v4/issuers/" + FancyMarketplaceEnvironment.CONSUMER_DID)
                .build();
        Response tirResponse = HTTP_CLIENT.newCall(didCheckRequest).execute();
        assertEquals(HttpStatus.SC_OK, tirResponse.code(), "The did should be registered at the trust-anchor.");
        tirResponse.body().close();
    }

    @Given("Fancy Marketplace is not allowed to create a cluster at M&P Operations.")
    public void fmNotAllowedToCreateCluster() throws Exception {
        assertThrows(AssertionFailedError.class, () ->
                getAccessTokenForFancyMarketplace(OPERATOR_CREDENTIAL, OPERATOR_SCOPE, MPOperationsEnvironment.PROVIDER_API_ADDRESS), "Fancy Marketplace is not allowed to use the operator credential.");
        String userToken = getAccessTokenForFancyMarketplace(USER_CREDENTIAL, DEFAULT_SCOPE, MPOperationsEnvironment.PROVIDER_API_ADDRESS);
        Request createClusterRequest = createK8SClusterRequest(userToken);
        Response creationResponse = HTTP_CLIENT.newCall(createClusterRequest).execute();
        creationResponse.body().close();
        assertEquals(HttpStatus.SC_FORBIDDEN, creationResponse.code(), "The creation should not be allowed.");
    }

    private static Request getTheDetailedReport(String accessToken, String transferProcessId) throws IOException {
        return new Request.Builder()
                .get()
                .url(MPOperationsEnvironment.PROVIDER_TPP_DATA_API_ADDRESS + "/ngsi-ld/v1/entities/urn:ngsi-ld:UptimeReport:fms-1")
                .addHeader("Authorization", "Bearer " + accessToken)
                .addHeader("Accept", "application/json")
                .addHeader("transferId", transferProcessId)
                .build();
    }

    private static Request createK8SClusterRequest(String accessToken) throws IOException {
        Map clusterEntity = Map.of("type", "K8SCluster",
                "id", "urn:ngsi-ld:K8SCluster:fancy-marketplace",
                "name", Map.of("type", "Property", "value", "Fancy Marketplace Cluster"),
                "numNodes", Map.of("type", "Property", "value", "3"),
                "k8sVersion", Map.of("type", "Property", "value", "1.26.0"));
        RequestBody clusterCreationBody = RequestBody.create(OBJECT_MAPPER.writeValueAsString(clusterEntity), okhttp3.MediaType.parse(MediaType.APPLICATION_JSON));
        return new Request.Builder()
                .post(clusterCreationBody)
                .url(MPOperationsEnvironment.PROVIDER_API_ADDRESS + "/ngsi-ld/v1/entities")
                .addHeader("Authorization", "Bearer " + accessToken)
                .addHeader("Accept", "application/json")
                .build();
    }

    @Given("M&P Operations allows self-registration of organizations.")
    public void allowSelfRegistration() throws Exception {
        createPolicyAtMP("allowProductOffering");
        createPolicyAtMP("allowSelfRegistration");
        // we need to wait a little for the policies to be updated
        Thread.sleep(10000);
    }

    @Given("M&P Operations allows to buy its offerings.")
    public void allowProductOrder() throws Exception {
        createPolicyAtMP("allowProductOrder");
        // we need to wait a little for the policies to be updated
        Thread.sleep(10000);

    }

    private void createPolicyAtMP(String policy) throws IOException {
        RequestBody policyBody = RequestBody.create(getPolicy(policy), okhttp3.MediaType.parse(MediaType.APPLICATION_JSON));
        Request policyCreationRequest = new Request.Builder()
                .post(policyBody)
                .url(MPOperationsEnvironment.PROVIDER_PAP_ADDRESS + "/policy")
                .build();
        Response policyCreationResponse = HTTP_CLIENT.newCall(policyCreationRequest).execute();
        assertEquals(HttpStatus.SC_OK, policyCreationResponse.code(), "The policy should have been created.");
        policyCreationResponse.body().close();
        createdPolicies.add(policyCreationResponse.header("Location"));
    }

    @Given("M&P Operations offers a managed kubernetes.")
    public void createManagedKubernetesOffering() throws Exception {
        CategoryCreateVO categoryCreateVO = new CategoryCreateVO()
                .description("Reports")
                .name("Reports Category");
        RequestBody categoryRequestBody = RequestBody.create(OBJECT_MAPPER.writeValueAsString(categoryCreateVO), okhttp3.MediaType.parse(MediaType.APPLICATION_JSON));
        Request categoryRequest = new Request.Builder()
                .post(categoryRequestBody)
                .url(MPOperationsEnvironment.TMF_DIRECT_ADDRESS + "/tmf-api/productCatalogManagement/v4/category")
                .build();
        Response categoryResponse = HTTP_CLIENT.newCall(categoryRequest).execute();
        assertEquals(HttpStatus.SC_CREATED, categoryResponse.code(), "The category should have been created.");

        CategoryVO categoryVO = OBJECT_MAPPER.readValue(categoryResponse.body().string(), CategoryVO.class);
        CatalogCreateVO catalogCreateVO = new CatalogCreateVO()
                .description("M&P Operations Catalog")
                .name("M&P Operations Data")
                .category(List.of(new CategoryRefVO()
                        .id(categoryVO.getId())));
        categoryResponse.body().close();

        RequestBody catalogRequestBody = RequestBody.create(OBJECT_MAPPER.writeValueAsString(catalogCreateVO), okhttp3.MediaType.parse(MediaType.APPLICATION_JSON));
        Request catalogRequest = new Request.Builder()
                .post(catalogRequestBody)
                .url(MPOperationsEnvironment.TMF_DIRECT_ADDRESS + "/tmf-api/productCatalogManagement/v4/catalog")
                .build();
        Response catalogResponse = HTTP_CLIENT.newCall(catalogRequest).execute();
        assertEquals(HttpStatus.SC_CREATED, catalogResponse.code(), "The catalog should have been created.");
        catalogResponse.body().close();

        ProductSpecificationCreateVO pscVo = new ProductSpecificationCreateVO()
                .brand("M&P Operations")
                .version("1.0.0")
                .lifecycleStatus("ACTIVE")
                .name("M&P K8S").productSpecCharacteristic(List.of(
                        new ProductSpecificationCharacteristicVO()
                                .id("endpointUrl")
                                .name("K8S Service Endpoint")
                                .valueType("endpointUrl")
                                .productSpecCharacteristicValue(
                                        List.of(
                                                new CharacteristicValueSpecificationVO()
                                                        .value(MPOperationsEnvironment.PROVIDER_TPP_DATA_API_ADDRESS)
                                                        .isDefault(true))),
                        new ProductSpecificationCharacteristicVO()
                                .id("endpointDescription")
                                .name("K8S Service Endpoint Description")
                                .valueType("endpointDescription")
                                .productSpecCharacteristicValue(
                                        List.of(
                                                new CharacteristicValueSpecificationVO()
                                                        .value("Endpoint of the K8S service."))),
                        new ProductSpecificationCharacteristicVO()
                                .id("credentialsConfig")
                                .name("Credentials Config for the Target Service")
                                .valueType("credentialsConfiguration")
                                .atSchemaLocation(URI.create("https://raw.githubusercontent.com/FIWARE/contract-management/refs/heads/main/schemas/credentials/credentialConfigCharacteristic.json"))
                                .productSpecCharacteristicValue(
                                        List.of(
                                                new CharacteristicValueSpecificationVO()
                                                        .value(Map.of(
                                                                "credentialsType", "OperatorCredential",
                                                                "claims", List.of(
                                                                        Map.of("name", "roles",
                                                                                "path", "$.roles[?(@.target==\\\"" + MPOperationsEnvironment.PROVIDER_DID + "\\\")].names[*]",
                                                                                "allowedValues", List.of("OPERATOR"))))
                                                        )
                                        ))));

        RequestBody specificationRequestBody = RequestBody.create(OBJECT_MAPPER.writeValueAsString(pscVo), okhttp3.MediaType.parse(MediaType.APPLICATION_JSON));
        Request specificationRequest = new Request.Builder()
                .post(specificationRequestBody)
                .url(MPOperationsEnvironment.TMF_DIRECT_ADDRESS + "/tmf-api/productCatalogManagement/v4/productSpecification")
                .build();
        Response specificationResponse = HTTP_CLIENT.newCall(specificationRequest).execute();
        assertEquals(HttpStatus.SC_CREATED, specificationResponse.code(), "The specification should have been created.");
        ProductSpecificationVO createdSpec = OBJECT_MAPPER.readValue(specificationResponse.body().string(), ProductSpecificationVO.class);
        specificationResponse.body().close();

        ProductOfferingCreateVO productOfferingCreate = new ProductOfferingCreateVO()
                .lifecycleStatus("ACTIVE")
                .name("M&P K8S Offering")
                .category(List.of(new CategoryRefVO().id(categoryVO.getId())))
                .version("1.0.0")
                .productSpecification(new ProductSpecificationRefVO().id(createdSpec.getId()));
        RequestBody productOfferingBody = RequestBody.create(OBJECT_MAPPER.writeValueAsString(productOfferingCreate), okhttp3.MediaType.parse(MediaType.APPLICATION_JSON));
        Request productOfferingRequest = new Request.Builder()
                .post(productOfferingBody)
                .url(MPOperationsEnvironment.TMF_DIRECT_ADDRESS + "/tmf-api/productCatalogManagement/v4/productOffering")
                .build();
        Response productOfferingResponse = HTTP_CLIENT.newCall(productOfferingRequest).execute();
        productOfferingResponse.body().close();
        assertEquals(HttpStatus.SC_CREATED, productOfferingResponse.code(), "The offering should have been created.");
    }


    @Given("M&P Operations offers detailed reports.")
    public void createReportsOffering() throws Exception {
        CategoryCreateVO categoryCreateVO = new CategoryCreateVO()
                .description("Reports about operations data.")
                .name("Reports Category");
        RequestBody categoryRequestBody = RequestBody.create(OBJECT_MAPPER.writeValueAsString(categoryCreateVO), okhttp3.MediaType.parse(MediaType.APPLICATION_JSON));
        Request categoryRequest = new Request.Builder()
                .post(categoryRequestBody)
                .url(MPOperationsEnvironment.TMF_DIRECT_ADDRESS + "/tmf-api/productCatalogManagement/v4/category")
                .build();
        Response categoryResponse = HTTP_CLIENT.newCall(categoryRequest).execute();
        assertEquals(HttpStatus.SC_CREATED, categoryResponse.code(), "The category should have been created.");

        CategoryVO categoryVO = OBJECT_MAPPER.readValue(categoryResponse.body().string(), CategoryVO.class);
        CatalogCreateVO catalogCreateVO = new CatalogCreateVO()
                .description("M&P Operations Catalog")
                .name("M&P Operations Data")
                .category(List.of(new CategoryRefVO()
                        .id(categoryVO.getId())));
        categoryResponse.body().close();

        RequestBody catalogRequestBody = RequestBody.create(OBJECT_MAPPER.writeValueAsString(catalogCreateVO), okhttp3.MediaType.parse(MediaType.APPLICATION_JSON));
        Request catalogRequest = new Request.Builder()
                .post(catalogRequestBody)
                .url(MPOperationsEnvironment.TMF_DIRECT_ADDRESS + "/tmf-api/productCatalogManagement/v4/catalog")
                .build();
        Response catalogResponse = HTTP_CLIENT.newCall(catalogRequest).execute();
        assertEquals(HttpStatus.SC_CREATED, catalogResponse.code(), "The catalog should have been created.");
        catalogResponse.body().close();
        ProductSpecificationCreateVO pscVo = new ProductSpecificationCreateVO()
                .brand("M&P Operations")
                .version("1.0.0")
                .lifecycleStatus("ACTIVE")
                .name("M&P Uptime Reports")
                .productSpecCharacteristic(List.of(
                        new ProductSpecificationCharacteristicVO()
                                .id("endpointUrl")
                                .name("Reporting Service Endpoint")
                                .valueType("endpointUrl")
                                .productSpecCharacteristicValue(
                                        List.of(
                                                new CharacteristicValueSpecificationVO()
                                                        .value(MPOperationsEnvironment.PROVIDER_TPP_DATA_API_ADDRESS)
                                                        .isDefault(true))),
                        new ProductSpecificationCharacteristicVO()
                                .id("endpointDescription")
                                .name("Reporting Service Endpoint Description")
                                .valueType("endpointDescription")
                                .productSpecCharacteristicValue(
                                        List.of(
                                                new CharacteristicValueSpecificationVO()
                                                        .value("Endpoint of the reporting service."))),
                        new ProductSpecificationCharacteristicVO()
                                .id("credentialsConfig")
                                .name("Credentials Config for the Target Service")
                                .valueType("credentialsConfiguration")
                                .atSchemaLocation(URI.create("https://raw.githubusercontent.com/FIWARE/contract-management/refs/heads/main/schemas/credentials/credentialConfigCharacteristic.json"))
                                .productSpecCharacteristicValue(
                                        List.of(
                                                new CharacteristicValueSpecificationVO()
                                                        .value(Map.of(
                                                                "credentialsType", "OperatorCredential",
                                                                "claims", List.of(
                                                                        Map.of("name", "roles",
                                                                                "path", "$.roles[?(@.target==\\\"" + MPOperationsEnvironment.PROVIDER_DID + "\\\")].names[*]",
                                                                                "allowedValues", List.of("OPERATOR"))))
                                                        )
                                        ))
                ));
        RequestBody specificationRequestBody = RequestBody.create(OBJECT_MAPPER.writeValueAsString(pscVo), okhttp3.MediaType.parse(MediaType.APPLICATION_JSON));
        Request specificationRequest = new Request.Builder()
                .post(specificationRequestBody)
                .url(MPOperationsEnvironment.TMF_DIRECT_ADDRESS + "/tmf-api/productCatalogManagement/v4/productSpecification")
                .build();
        Response specificationResponse = HTTP_CLIENT.newCall(specificationRequest).execute();
        assertEquals(HttpStatus.SC_CREATED, specificationResponse.code(), "The specification should have been created.");
        ProductSpecificationVO createdSpec = OBJECT_MAPPER.readValue(specificationResponse.body().string(), ProductSpecificationVO.class);
        specificationResponse.body().close();

        ProductOfferingCreateVO productOfferingCreate = new ProductOfferingCreateVO()
                .lifecycleStatus("ACTIVE")
                .name("M&P Uptime Reports Offering")
                .version("1.0.0")
                .category(List.of(new CategoryRefVO().id(categoryVO.getId())))
                .productSpecification(new ProductSpecificationRefVO().id(createdSpec.getId()));
        RequestBody productOfferingBody = RequestBody.create(OBJECT_MAPPER.writeValueAsString(productOfferingCreate), okhttp3.MediaType.parse(MediaType.APPLICATION_JSON));
        Request productOfferingRequest = new Request.Builder()
                .post(productOfferingBody)
                .url(MPOperationsEnvironment.TMF_DIRECT_ADDRESS + "/tmf-api/productCatalogManagement/v4/productOffering")
                .build();
        Response productOfferingResponse = HTTP_CLIENT.newCall(productOfferingRequest).execute();
        productOfferingResponse.body().close();
        assertEquals(HttpStatus.SC_CREATED, productOfferingResponse.code(), "The offering should have been created.");
    }

    @When("Fancy Marketplace registers itself at M&P Operations.")
    public void registerAtMP() throws Exception {
        String accessToken = getAccessTokenForFancyMarketplace(USER_CREDENTIAL, DEFAULT_SCOPE, MPOperationsEnvironment.PROVIDER_API_ADDRESS);

        CharacteristicVO didCharacteristic = new CharacteristicVO()
                .name("did")
                .value(FancyMarketplaceEnvironment.CONSUMER_DID);

        OrganizationCreateVO organizationCreateVO = new OrganizationCreateVO()
                .organizationType("Consumer")
                .name("Fancy Marketplace Inc.")
                .tradingName(FancyMarketplaceEnvironment.CONSUMER_DID)
                .externalReference(List.of(new ExternalReferenceVO()
                        .externalReferenceType("idm_id")
                        .name(FancyMarketplaceEnvironment.CONSUMER_DID)))
                .partyCharacteristic(List.of(didCharacteristic));

        RequestBody organizationCreateBody = RequestBody.create(OBJECT_MAPPER.writeValueAsString(organizationCreateVO), okhttp3.MediaType.parse(MediaType.APPLICATION_JSON));
        Request organizationCreateRequest = new Request.Builder()
                .post(organizationCreateBody)
                .url(MPOperationsEnvironment.TM_FORUM_API_ADDRESS + "/tmf-api/party/v4/organization")
                .addHeader("Authorization", "Bearer " + accessToken)
                .build();
        Response organizationCreateResponse = HTTP_CLIENT.newCall(organizationCreateRequest).execute();
        try {
            assertEquals(HttpStatus.SC_CREATED, organizationCreateResponse.code(), "The organization should have been created.");
            fancyMarketplaceRegistration = OBJECT_MAPPER.readValue(organizationCreateResponse.body().string(), OrganizationVO.class);
        } finally {
            organizationCreateResponse.body().close();
        }
    }

    @When("Fancy Marketplace buys access to M&P's k8s services.")
    public void buyAccess() throws Exception {
        String accessToken = getAccessTokenForFancyMarketplace(USER_CREDENTIAL, DEFAULT_SCOPE, MPOperationsEnvironment.PROVIDER_API_ADDRESS);
        Request offerRequest = new Request.Builder()
                .get()
                .url(MPOperationsEnvironment.TM_FORUM_API_ADDRESS + "/tmf-api/productCatalogManagement/v4/productOffering")
                .addHeader("Authorization", "Bearer " + accessToken)
                .build();
        Response offerResponse = HTTP_CLIENT.newCall(offerRequest).execute();
        assertEquals(HttpStatus.SC_OK, offerResponse.code(), "The offer should have been returend");
        List<ProductOfferingVO> offers = OBJECT_MAPPER.readValue(offerResponse.body().string(), new TypeReference<List<ProductOfferingVO>>() {
        });
        offerResponse.body().close();
        Optional<String> optionalId = offers.stream()
                .map(ProductOfferingVO::getId)
                .findFirst();
        assertTrue(optionalId.isPresent(), "The id should be present.");


        ProductOfferingRefVO productOfferingRefVO = new ProductOfferingRefVO()
                .id(optionalId.get());
        ProductOrderItemVO pod = new ProductOrderItemVO()
                .id("my-item")
                .action(OrderItemActionTypeVO.ADD)
                .productOffering(productOfferingRefVO);
        RelatedPartyVO relatedPartyVO = new RelatedPartyVO()
                .id(fancyMarketplaceRegistration.getId());
        ProductOrderCreateVO poc = new ProductOrderCreateVO()
                .productOrderItem(List.of(pod))
                .relatedParty(List.of(relatedPartyVO));
        RequestBody pocBody = RequestBody.create(OBJECT_MAPPER.writeValueAsString(poc), okhttp3.MediaType.parse(MediaType.APPLICATION_JSON));
        Request pocRequest = new Request.Builder()
                .post(pocBody)
                .url(MPOperationsEnvironment.TM_FORUM_API_ADDRESS + "/tmf-api/productOrderingManagement/v4/productOrder")
                .addHeader("Authorization", "Bearer " + accessToken)
                .build();
        Response pocResponse = HTTP_CLIENT.newCall(pocRequest).execute();
        assertEquals(HttpStatus.SC_CREATED, pocResponse.code(), "The product ordering should have been created.");
        ProductOrderVO productOrderVO = OBJECT_MAPPER.readValue(pocResponse.body().string(), ProductOrderVO.class);
        pocResponse.body().close();


        ProductOrderUpdateVO productOrderUpdateVO = new ProductOrderUpdateVO()
                .state(ProductOrderStateTypeVO.COMPLETED);
        RequestBody updateBody = RequestBody.create(OBJECT_MAPPER.writeValueAsString(productOrderUpdateVO), okhttp3.MediaType.parse(MediaType.APPLICATION_JSON));
        Request updateRequest = new Request.Builder()
                .patch(updateBody)
                .url(MPOperationsEnvironment.TM_FORUM_API_ADDRESS + "/tmf-api/productOrderingManagement/v4/productOrder/" + productOrderVO.getId())
                .addHeader("Authorization", "Bearer " + accessToken)
                .build();
        Response updateResponse = HTTP_CLIENT.newCall(updateRequest).execute();
        updateResponse.body().close();
        assertEquals(HttpStatus.SC_OK, updateResponse.code(), "The product ordering should have been updated.");

    }

    @When("Fancy Marketplace buys access to M&P's uptime reports.")
    public void buyAccessToReports() throws Exception {
        String accessToken = getAccessTokenForFancyMarketplace(USER_CREDENTIAL, DEFAULT_SCOPE, MPOperationsEnvironment.PROVIDER_API_ADDRESS);
        Request offerRequest = new Request.Builder()
                .get()
                .url(MPOperationsEnvironment.TM_FORUM_API_ADDRESS + "/tmf-api/productCatalogManagement/v4/productOffering")
                .addHeader("Authorization", "Bearer " + accessToken)
                .build();
        Response offerResponse = HTTP_CLIENT.newCall(offerRequest).execute();
        assertEquals(HttpStatus.SC_OK, offerResponse.code(), "The offer should have been returend");
        List<ProductOfferingVO> offers = OBJECT_MAPPER.readValue(offerResponse.body().string(), new TypeReference<List<ProductOfferingVO>>() {
        });
        offerResponse.body().close();

        Optional<String> optionalId = offers.stream()
                .map(ProductOfferingVO::getId)
                .findFirst();
        assertTrue(optionalId.isPresent(), "The id should be present.");

        ProductOfferingRefVO productOfferingRefVO = new ProductOfferingRefVO()
                .id(optionalId.get());
        ProductOrderItemVO pod = new ProductOrderItemVO()
                .id("my-item")
                .action(OrderItemActionTypeVO.ADD)
                .productOffering(productOfferingRefVO);
        RelatedPartyVO relatedPartyVO = new RelatedPartyVO()
                .id(fancyMarketplaceRegistration.getId());
        ProductOrderCreateVO poc = new ProductOrderCreateVO()
                .productOrderItem(List.of(pod))
                .relatedParty(List.of(relatedPartyVO));
        RequestBody pocBody = RequestBody.create(OBJECT_MAPPER.writeValueAsString(poc), okhttp3.MediaType.parse(MediaType.APPLICATION_JSON));
        Request pocRequest = new Request.Builder()
                .post(pocBody)
                .url(MPOperationsEnvironment.TM_FORUM_API_ADDRESS + "/tmf-api/productOrderingManagement/v4/productOrder")
                .addHeader("Authorization", "Bearer " + accessToken)
                .build();
        Response pocResponse = HTTP_CLIENT.newCall(pocRequest).execute();
        ProductOrderVO productOrderVO = OBJECT_MAPPER.readValue(pocResponse.body().string(), ProductOrderVO.class);
        pocResponse.body().close();
        assertEquals(HttpStatus.SC_CREATED, pocResponse.code(), "The product ordering should have been created.");

        ProductOrderUpdateVO productOrderUpdateVO = new ProductOrderUpdateVO()
                .state(ProductOrderStateTypeVO.COMPLETED);
        RequestBody updateBody = RequestBody.create(OBJECT_MAPPER.writeValueAsString(productOrderUpdateVO), okhttp3.MediaType.parse(MediaType.APPLICATION_JSON));
        Request updateRequest = new Request.Builder()
                .patch(updateBody)
                .url(MPOperationsEnvironment.TM_FORUM_API_ADDRESS + "/tmf-api/productOrderingManagement/v4/productOrder/" + productOrderVO.getId())
                .addHeader("Authorization", "Bearer " + accessToken)
                .build();
        Response updateResponse = HTTP_CLIENT.newCall(updateRequest).execute();
        updateResponse.body().close();
        assertEquals(HttpStatus.SC_OK, updateResponse.code(), "The product ordering should have been created.");
    }

    @When("M&P Operations registers a policy to allow every participant access to its energy reports.")
    public void mpRegisterEnergyReportPolicy() throws Exception {
        createPolicyAtMP("energyReport");
    }

    @When("M&P Operations allows operators to create clusters.")
    public void mpRegisterClusterCreatePolicy() throws Exception {
        createPolicyAtMP("clusterCreate");
    }

    @When("M&P Operations allows to read its dcat-catalog.")
    public void mpRegisterCatalogReadPolicy() throws Exception {
        createPolicyAtMP("allowCatalogRead");
    }

    @When("M&P Operations allows to read its agreements.")
    public void mpRegisterAgreementPolicy() throws Exception {
        createPolicyAtMP("allowTMFAgreementRead");
    }

    @When("M&P Operations allows operators to read uptime reports.")
    public void mpRegisterUptimeReportPolicy() throws Exception {
        createPolicyAtMP("uptimeReport");
    }

    @When("M&P Operations allows operators to request data transfers.")
    public void mpRegisterDataTransferPolicy() throws Exception {
        createPolicyAtMP("transferRequest");
    }

    @When("M&P Operations creates an energy report.")
    public void createEnergyReport() throws Exception {
        Map offerEntity = Map.of("type", "EnergyReport",
                "id", "urn:ngsi-ld:EnergyReport:fms-1",
                "name", Map.of("type", "Property", "value", "Standard Server"),
                "consumption", Map.of("type", "Property", "value", "94"));
        RequestBody requestBody = RequestBody.create(OBJECT_MAPPER.writeValueAsString(offerEntity), okhttp3.MediaType.parse(MediaType.APPLICATION_JSON));

        Request creationRequest = new Request.Builder()
                .url(MPOperationsEnvironment.SCORPIO_ADDRESS + "/ngsi-ld/v1/entities")
                .post(requestBody)
                .build();
        Response creationResponse = HTTP_CLIENT.newCall(creationRequest).execute();
        // Fail here with the broker's answer rather than as a 404 on the first read of the entity.
        String creationBody = creationResponse.body().string();
        assertEquals(HttpStatus.SC_CREATED, creationResponse.code(),
                "The entity should have been created. Response: " + creationBody);
        createdEntities.add("urn:ngsi-ld:EnergyReport:fms-1");
    }

    @When("M&P Operations creates an uptime report.")
    public void createUptimeReport() throws Exception {
        Map offerEntity = Map.of("type", "UptimeReport",
                "id", "urn:ngsi-ld:UptimeReport:fms-1",
                "name", Map.of("type", "Property", "value", "Standard Server"),
                "uptime", Map.of("type", "Property", "value", "99.9"));
        RequestBody requestBody = RequestBody.create(OBJECT_MAPPER.writeValueAsString(offerEntity), okhttp3.MediaType.parse(MediaType.APPLICATION_JSON));

        Request creationRequest = new Request.Builder()
                .url(MPOperationsEnvironment.SCORPIO_ADDRESS + "/ngsi-ld/v1/entities")
                .post(requestBody)
                .build();
        Response creationResponse = HTTP_CLIENT.newCall(creationRequest).execute();
        assertEquals(HttpStatus.SC_CREATED, creationResponse.code(), "The entity should have been created.");
        creationResponse.body().close();
        createdEntities.add("urn:ngsi-ld:UptimeReport:fms-1");
    }

    @When("Fancy Marketplace issues a user credential to its employee.")
    public void issueUserCredentialToEmployee() throws Exception {
        String accessToken = FancyMarketplaceEnvironment.loginToConsumerKeycloak(TEST_USER_NAME);
        fancyMarketplaceEmployeeWallet.getCredentialFromIssuer(accessToken, FancyMarketplaceEnvironment.CONSUMER_KEYCLOAK_ADDRESS, USER_CREDENTIAL);
    }

    @When("Fancy Marketplace issues a LegalPersonCredential to its employee.")
    public void issueLegalPersonCredentialToEmployee() throws Exception {
        String accessToken = FancyMarketplaceEnvironment.loginToConsumerKeycloak(TEST_USER_NAME);
        fancyMarketplaceEmployeeWallet.getCredentialFromIssuer(
                accessToken,
                FancyMarketplaceEnvironment.CONSUMER_KEYCLOAK_ADDRESS,
                LEGAL_PERSON_CREDENTIAL);
    }

    @When("Fancy Marketplace issues an operator credential to its employee.")
    public void issueOperatorCredentialToEmployee() throws Exception {
        String accessToken = FancyMarketplaceEnvironment.loginToConsumerKeycloak(OPERATOR_USER_NAME);
        fancyMarketplaceEmployeeWallet.getCredentialFromIssuer(accessToken, FancyMarketplaceEnvironment.CONSUMER_KEYCLOAK_ADDRESS, OPERATOR_CREDENTIAL);
    }

    @When("Fancy Marketplace requests and starts the Data Transfer.")
    public void requestDataTransfer() throws Exception {
        Awaitility.await().atMost(Duration.ofSeconds(60)).untilAsserted(() -> {
            try {
                String accessToken = getAccessTokenForFancyMarketplace(OPERATOR_CREDENTIAL, OPERATOR_SCOPE, MPOperationsEnvironment.PROVIDER_TPP_API_ADDRESS);
                log.debug("The token {}", accessToken);
                String agreementId = getAgreementId(accessToken);
                String consumerPid = "urn:uuid:" + UUID.randomUUID();
                transferProcessId = requestTransfer(accessToken, consumerPid, agreementId);
                startTransfer(accessToken, consumerPid, transferProcessId);
            } catch (Throwable t) {
                throw new AssertionFailedError(String.format("Was not able to start the data transfer: %s", t));
            }
        });
    }

    @Then("Fancy Marketplace operators can get the report.")
    public void getTheReports() throws Exception {
        Awaitility.await().atMost(Duration.ofSeconds(60)).untilAsserted(() -> {
            String accessToken = getAccessTokenForFancyMarketplace(OPERATOR_CREDENTIAL, OPERATOR_SCOPE, MPOperationsEnvironment.PROVIDER_API_ADDRESS);
            Request reportRequest = getTheDetailedReport(accessToken, transferProcessId);
            Response reportResponse = HTTP_CLIENT.newCall(reportRequest).execute();
            try {
                assertEquals(HttpStatus.SC_OK, reportResponse.code(), "The report should now have been returned.");
            } finally {
                reportResponse.body().close();
            }
        });
    }

    @Then("Fancy Marketplace operators can create clusters.")
    public void createK8SCluster() throws Exception {
        Awaitility.await().atMost(Duration.ofSeconds(60)).untilAsserted(() -> {
            try {
                String accessToken = getAccessTokenForFancyMarketplace(OPERATOR_CREDENTIAL, OPERATOR_SCOPE, MPOperationsEnvironment.PROVIDER_API_ADDRESS);
                Request creationRequest = createK8SClusterRequest(accessToken);
                Response creationResponse = HTTP_CLIENT.newCall(creationRequest).execute();
                try {
                    assertEquals(HttpStatus.SC_CREATED, creationResponse.code(), "The cluster should now have been created.");
                } finally {
                    creationResponse.body().close();
                }
            } catch (Throwable t) {
                throw new AssertionFailedError(String.format("Error: %s", t));
            }
        });

        createdEntities.add("urn:ngsi-ld:K8SCluster:fancy-marketplace");
    }

    @Then("Fancy Marketplace' employee can access the EnergyReport.")
    public void accessTheEnergyReport() throws Exception {
        String accessToken = getAccessTokenForFancyMarketplace(USER_CREDENTIAL, DEFAULT_SCOPE, MPOperationsEnvironment.PROVIDER_API_ADDRESS);
        Request authenticatedEntityRequest = new Request.Builder()
                .get()
                .url(MPOperationsEnvironment.PROVIDER_API_ADDRESS + "/ngsi-ld/v1/entities/urn:ngsi-ld:EnergyReport:fms-1")
                .addHeader("Authorization", "Bearer " + accessToken)
                .addHeader("Accept", "application/json")
                .build();

        Awaitility.await()
                .atMost(Duration.ofSeconds(20))
                .until(() -> {
                    Response r = HTTP_CLIENT.newCall(authenticatedEntityRequest).execute();
                    try {
                        return HttpStatus.SC_OK == r.code();
                    } finally {
                        r.body().close();
                    }
                });
    }

    @Then("M&P Operations uptime report service is offered at the IDSA Catalog Endpoint.")
    public void accessCatalogEndpoint() throws Exception {

        Awaitility.await()
                .atMost(Duration.ofSeconds(60))
                .untilAsserted(() -> {
                    String accessToken = getAccessTokenForFancyMarketplace(USER_CREDENTIAL, DEFAULT_SCOPE, MPOperationsEnvironment.PROVIDER_API_ADDRESS);
                    Request authenticatedCatalogRequest = new Request.Builder().get()
                            .url(MPOperationsEnvironment.PROVIDER_TPP_API_ADDRESS + "/api/v1/catalogs")
                            .addHeader("Authorization", "Bearer " + accessToken)
                            .addHeader("Accept", "application/json")
                            .build();
                    Response catalogResponse = HTTP_CLIENT.newCall(authenticatedCatalogRequest).execute();
                    assertEquals(HttpStatus.SC_OK, catalogResponse.code(), "The catalog should have been returned.");
                    List<DcatCatalog> dcatCatalog = OBJECT_MAPPER.readValue(catalogResponse.body().string(), new TypeReference<List<DcatCatalog>>() {
                    });
                    catalogResponse.body().close();
                    assertEquals(1, dcatCatalog.size(), "The catalog entry should have been returned.");

                    DcatCatalog theCatalog = dcatCatalog.get(0);
                    assertEquals("dcat:Catalog", theCatalog.getType(), "The catalog should be of the correct type.");
                    assertEquals(1, theCatalog.getService().size(), "The offered service should be included.");

                    DcatService theService = theCatalog.getService().get(0);
                    assertEquals("dcat:DataService", theService.getType(), "The service should be of correct type.");
                    assertEquals(MPOperationsEnvironment.PROVIDER_TPP_DATA_API_ADDRESS, theService.getEndpointUrl(), "The correct endpoint should be returned for the service.");
                });


    }


    private static void startTransfer(String accessToken, String consumerPid, String providerPid) throws Exception {
        TransferStartMessage transferStartMessage = new TransferStartMessage();
        transferStartMessage.setConsumerPid(consumerPid);
        transferStartMessage.setProviderPid(providerPid);
        RequestBody requestBody = RequestBody.create(OBJECT_MAPPER.writeValueAsString(transferStartMessage), okhttp3.MediaType.parse(MediaType.APPLICATION_JSON));

        Request transferRequest = new Request.Builder()
                .post(requestBody)
                .url(MPOperationsEnvironment.PROVIDER_TPP_API_ADDRESS + "/transfers/" + providerPid + "/start")
                .addHeader("Authorization", "Bearer " + accessToken)
                .build();
        Response transferResponse = HTTP_CLIENT.newCall(transferRequest).execute();
        transferResponse.body().close();
        assertEquals(HttpStatus.SC_OK, transferResponse.code(), "The transfer should have been started.");
    }

    private static String requestTransfer(String accessToken, String consumerPid, String agreementId) throws Exception {
        TransferRequestMessage transferRequestMessage = new TransferRequestMessage();
        transferRequestMessage.setAgreementId(agreementId);
        transferRequestMessage.setConsumerPid(consumerPid);
        transferRequestMessage.setCallbackAddress(FancyMarketplaceEnvironment.CONSUMER_TPP_ADDRESS);
        RequestBody requestBody = RequestBody.create(OBJECT_MAPPER.writeValueAsString(transferRequestMessage), okhttp3.MediaType.parse(MediaType.APPLICATION_JSON));

        Request transferRequest = new Request.Builder()
                .post(requestBody)
                .url(MPOperationsEnvironment.PROVIDER_TPP_API_ADDRESS + "/transfers/request")
                .addHeader("Authorization", "Bearer " + accessToken)
                .build();
        Response transferResponse = HTTP_CLIENT.newCall(transferRequest).execute();
        assertEquals(HttpStatus.SC_CREATED, transferResponse.code(), "The transfer should have been requested.");
        String providerPid = OBJECT_MAPPER.readValue(transferResponse.body().string(), TransferRequestResponse.class).getProviderPid();
        transferResponse.body().close();
        return providerPid;
    }

    private static String getAgreementId(String accessToken) throws Exception {
        Request orderRequest = new Request.Builder()
                .get()
                .url(MPOperationsEnvironment.TM_FORUM_API_ADDRESS + "/tmf-api/productOrderingManagement/v4/productOrder")
                .addHeader("Authorization", "Bearer " + accessToken)
                .build();
        Response orderResponse = HTTP_CLIENT.newCall(orderRequest).execute();
        assertEquals(HttpStatus.SC_OK, orderResponse.code(), "The orders should have been returned.");
        List<ProductOrder> orders = OBJECT_MAPPER.readValue(orderResponse.body().string(), new TypeReference<List<ProductOrder>>() {
        });
        orderResponse.body().close();
        assertEquals(1, orders.size(), "The agreement should have been returned.");

        String tmfAgreementId = orders.get(0).getAgreement().get(0).getId();
        Request agreementRequest = new Request.Builder()
                .get()
                .url(MPOperationsEnvironment.TM_FORUM_API_ADDRESS + "/tmf-api/agreementManagement/v4/agreement/" + tmfAgreementId)
                .addHeader("Authorization", "Bearer " + accessToken)
                .build();

        Response agreementResponse = HTTP_CLIENT.newCall(agreementRequest).execute();
        assertEquals(HttpStatus.SC_OK, agreementResponse.code(), "The agreement should have been returned.");
        TMFAgreement tmfAgreement = OBJECT_MAPPER.readValue(agreementResponse.body().string(), TMFAgreement.class);
        Optional<String> agreementId = tmfAgreement.getCharacteristic()
                .stream()
                .filter(characteristic -> characteristic.getName().equals("Data-Space-Protocol-Agreement-Id"))
                .map(Characteristic::getValue)
                .filter(Objects::nonNull)
                .filter(String.class::isInstance)
                .map(String.class::cast)
                .findAny();
        agreementResponse.body().close();
        assertTrue(agreementId.isPresent(), "The agreement id should be present.");

        return agreementId.get();
    }

    private String getAccessTokenForFancyMarketplace(String credentialId, String scope, String targetAddress) throws Exception {
        OpenIdConfiguration openIdConfiguration = MPOperationsEnvironment.getOpenIDConfiguration(targetAddress);
        assertTrue(openIdConfiguration.getGrantTypesSupported().contains(GRANT_TYPE_VP_TOKEN), "The M&P environment should support vp_tokens");
        assertTrue(openIdConfiguration.getResponseModeSupported().contains(RESPONSE_TYPE_DIRECT_POST), "The M&P environment should support direct_post");
        assertNotNull(openIdConfiguration.getTokenEndpoint(), "The M&P environment should provide a token endpoint.");

        String accessToken = fancyMarketplaceEmployeeWallet.exchangeCredentialForToken(openIdConfiguration, credentialId, scope);
        return accessToken;
    }

    private String getDid(String didHelperAddress) throws Exception {
        Request didRequest = new Request.Builder().url(didHelperAddress + "/did-material/did.env").build();
        Response didResponse = HTTP_CLIENT.newCall(didRequest).execute();
        String didEnv = didResponse.body().string();
        didResponse.body().close();
        return didEnv.split("=")[1];
    }

    private String getPolicy(String policyName) throws IOException {
        InputStream policyInputStream = this.getClass().getResourceAsStream(String.format("/policies/%s.json", policyName));
        StringBuilder sb = new StringBuilder();
        for (int ch; (ch = policyInputStream.read()) != -1; ) {
            sb.append((char) ch);
        }
        return sb.toString();
    }

    // --- LOCAL.MD: Trust Anchor Verification Steps ---

    /**
     * Verifies that the trust anchor's TIR endpoint is reachable and responds successfully.
     */
    @Given("The trust anchor TIR endpoint is available.")
    public void checkTirEndpointAvailable() throws Exception {
        Request tirRequest = new Request.Builder()
                .get()
                .url(TrustAnchorEnvironment.TIR_ADDRESS + "/v4/issuers")
                .build();
        Response tirResponse = HTTP_CLIENT.newCall(tirRequest).execute();
        try {
            assertEquals(HttpStatus.SC_OK, tirResponse.code(), "The TIR endpoint should be available.");
        } finally {
            tirResponse.body().close();
        }
    }

    /**
     * Verifies that the M&P Operations DID is registered at the trust anchor's TIR.
     */
    @Then("M&P Operations DID is registered at the trust anchor.")
    public void checkMPDIDAtTrustAnchor() throws Exception {
        Request didCheckRequest = new Request.Builder()
                .url(TrustAnchorEnvironment.TIR_ADDRESS + "/v4/issuers/" + MPOperationsEnvironment.PROVIDER_DID)
                .build();
        Response tirResponse = HTTP_CLIENT.newCall(didCheckRequest).execute();
        try {
            assertEquals(HttpStatus.SC_OK, tirResponse.code(), "M&P Operations DID should be registered at the trust anchor.");
        } finally {
            tirResponse.body().close();
        }
    }

    /**
     * Verifies that the Fancy Marketplace DID is registered at the trust anchor's TIR.
     */
    @Then("Fancy Marketplace DID is registered at the trust anchor.")
    public void checkFMDIDAtTrustAnchor() throws Exception {
        Request didCheckRequest = new Request.Builder()
                .url(TrustAnchorEnvironment.TIR_ADDRESS + "/v4/issuers/" + FancyMarketplaceEnvironment.CONSUMER_DID)
                .build();
        Response tirResponse = HTTP_CLIENT.newCall(didCheckRequest).execute();
        try {
            assertEquals(HttpStatus.SC_OK, tirResponse.code(), "Fancy Marketplace DID should be registered at the trust anchor.");
        } finally {
            tirResponse.body().close();
        }
    }

    /**
     * Verifies that the TIR lists all registered issuers and the list is non-empty.
     */
    @Then("The trust anchor lists all registered issuers.")
    public void trustAnchorListsIssuers() throws Exception {
        Request issuersRequest = new Request.Builder()
                .get()
                .url(TrustAnchorEnvironment.TIR_ADDRESS + "/v4/issuers")
                .build();
        Response issuersResponse = HTTP_CLIENT.newCall(issuersRequest).execute();
        try {
            assertEquals(HttpStatus.SC_OK, issuersResponse.code(), "The issuers list should be returned.");
            String body = issuersResponse.body().string();
            assertNotNull(body, "The issuers list response body should not be null.");
            assertFalse(body.isEmpty(), "The issuers list should not be empty.");
        } finally {
            issuersResponse.body().close();
        }
    }

    // --- LOCAL.MD: Credential Issuance Steps ---

    /**
     * Verifies that the consumer Keycloak instance exposes the openid-credential-issuer well-known endpoint.
     */
    @Given("The consumer Keycloak credential issuer is configured.")
    public void checkConsumerKeycloakIssuerConfigured() throws Exception {
        IssuerConfiguration issuerConfig = fancyMarketplaceEmployeeWallet
                .getIssuerConfiguration(FancyMarketplaceEnvironment.CONSUMER_KEYCLOAK_ADDRESS);
        assertNotNull(issuerConfig, "The issuer configuration should be returned.");
        assertNotNull(issuerConfig.getCredentialEndpoint(), "The credential endpoint should be configured.");
        assertFalse(issuerConfig.getCredentialConfigurationsSupported().isEmpty(),
                "At least one credential configuration should be supported.");
    }

    /**
     * Issues a user credential to the consumer employee via the OID4VCI Same-Device flow.
     * This exercises the complete flow: Keycloak login -> offer URI -> pre-authorized code -> credential.
     */
    @When("The consumer employee logs into Keycloak and receives a user credential.")
    public void consumerEmployeeGetsUserCredential() throws Exception {
        String accessToken = FancyMarketplaceEnvironment.loginToConsumerKeycloak(TEST_USER_NAME);
        fancyMarketplaceEmployeeWallet.getCredentialFromIssuer(
                accessToken, FancyMarketplaceEnvironment.CONSUMER_KEYCLOAK_ADDRESS, USER_CREDENTIAL);
    }

    /**
     * Verifies that the user credential was successfully stored in the wallet after issuance.
     */
    @Then("The user credential is stored in the wallet.")
    public void userCredentialIsStored() {
        String credential = fancyMarketplaceEmployeeWallet.getStoredCredential(USER_CREDENTIAL);
        assertNotNull(credential, "The user credential should be stored in the wallet.");
        assertFalse(credential.isEmpty(), "The stored credential should not be empty.");
    }

    /**
     * Verifies that the credential issuer metadata contains supported credential configurations
     * including the user-credential type.
     */
    @Then("The credential issuer metadata contains supported credential configurations.")
    public void credentialIssuerMetadataContainsConfigurations() throws Exception {
        IssuerConfiguration issuerConfig = fancyMarketplaceEmployeeWallet
                .getIssuerConfiguration(FancyMarketplaceEnvironment.CONSUMER_KEYCLOAK_ADDRESS);
        assertTrue(issuerConfig.getCredentialConfigurationsSupported().containsKey(USER_CREDENTIAL),
                "The issuer should support the user-credential configuration.");
    }

    // --- LOCAL.MD: Policy and Entity Creation Steps ---

    /**
     * Creates the energy report access policy at the provider's PAP endpoint.
     */
    @When("The provider creates an energy report access policy at the PAP.")
    public void providerCreatesEnergyReportPolicy() throws Exception {
        createPolicyAtMP("energyReport");
    }

    /**
     * Creates an EnergyReport entity directly at the provider's Scorpio broker.
     */
    @When("The provider creates an EnergyReport entity at Scorpio.")
    public void providerCreatesEnergyReportEntity() throws Exception {
        Map<String, Object> offerEntity = Map.of("type", "EnergyReport",
                "id", ENERGY_REPORT_ENTITY_ID,
                "name", Map.of("type", "Property", "value", "Orchestra Cities Headquarters"),
                "consumption", Map.of("type", "Property", "value", "94"),
                "unit", Map.of("type", "Property", "value", "kWh"),
                "period", Map.of("type", "Property", "value", "2026-07-15"),
                "renewableShare", Map.of("type", "Property", "value", "62"));
        RequestBody requestBody = RequestBody.create(
                OBJECT_MAPPER.writeValueAsString(offerEntity),
                okhttp3.MediaType.parse(MediaType.APPLICATION_JSON));
        Request creationRequest = new Request.Builder()
                .url(MPOperationsEnvironment.SCORPIO_ADDRESS + "/ngsi-ld/v1/entities")
                .post(requestBody)
                .build();
        Response creationResponse = HTTP_CLIENT.newCall(creationRequest).execute();
        try {
            assertEquals(HttpStatus.SC_CREATED, creationResponse.code(),
                    "The EnergyReport demo fixture should have been created.");
        } finally {
            creationResponse.body().close();
        }
        createdEntities.add(ENERGY_REPORT_ENTITY_ID);
    }

    /**
     * Verifies that the energy report policy exists and is active at the provider PAP.
     */
    @Then("The energy report policy is active at the provider PAP.")
    public void energyReportPolicyIsActive() throws Exception {
        Awaitility.await()
                .atMost(Duration.ofSeconds(POLICY_PROPAGATION_TIMEOUT_SECONDS))
                .untilAsserted(() -> {
                    Request getPolicies = new Request.Builder()
                            .url(MPOperationsEnvironment.PROVIDER_PAP_ADDRESS + "/policy")
                            .get().build();
                    Response policyResponse = HTTP_CLIENT.newCall(getPolicies).execute();
                    try {
                        assertEquals(HttpStatus.SC_OK, policyResponse.code(), "The PAP should return policies.");
                        String body = policyResponse.body().string();
                        assertTrue(body.contains("energyReport"),
                                "The energy report policy should be listed in the active policies.");
                    } finally {
                        policyResponse.body().close();
                    }
                });
    }

    // --- LOCAL.MD: OpenID Configuration and Data Access Steps ---

    /**
     * Verifies that the provider data service exposes a well-known openid-configuration endpoint
     * with the expected grant types and token endpoint.
     */
    @Then("The provider data service exposes an openid-configuration endpoint.")
    public void providerDataServiceExposesOpenIdConfig() throws Exception {
        OpenIdConfiguration config = MPOperationsEnvironment.getOpenIDConfiguration(
                MPOperationsEnvironment.PROVIDER_API_ADDRESS);
        assertNotNull(config, "The openid-configuration should be returned.");
        assertNotNull(config.getTokenEndpoint(), "A token endpoint should be provided.");
        assertTrue(config.getGrantTypesSupported().contains(GRANT_TYPE_VP_TOKEN),
                "The data service should support vp_token grant type.");
    }

    /**
     * Verifies that the Fancy Marketplace employee can exchange a user credential for an access token
     * via the OID4VP flow at the provider's data service.
     */
    @Then("Fancy Marketplace employee can exchange the credential for an access token.")
    public void fmEmployeeCanExchangeCredentialForToken() throws Exception {
        String accessToken = getAccessTokenForFancyMarketplace(USER_CREDENTIAL, DEFAULT_SCOPE,
                MPOperationsEnvironment.PROVIDER_API_ADDRESS);
        assertNotNull(accessToken, "The access token should be returned.");
        assertFalse(accessToken.isEmpty(), "The access token should not be empty.");
    }

    /**
     * Verifies that the Fancy Marketplace employee can access the EnergyReport entity
     * using the access token obtained via OID4VP.
     */
    @Then("Fancy Marketplace employee can access the EnergyReport with the access token.")
    public void fmEmployeeCanAccessEnergyReport() throws Exception {
        Awaitility.await()
                .atMost(Duration.ofSeconds(DATA_ACCESS_TIMEOUT_SECONDS))
                .untilAsserted(() -> {
                    String accessToken = getAccessTokenForFancyMarketplace(USER_CREDENTIAL, DEFAULT_SCOPE,
                            MPOperationsEnvironment.PROVIDER_API_ADDRESS);
                    Request entityRequest = new Request.Builder()
                            .get()
                            .url(MPOperationsEnvironment.PROVIDER_API_ADDRESS + "/ngsi-ld/v1/entities/" + ENERGY_REPORT_ENTITY_ID)
                            .addHeader("Authorization", "Bearer " + accessToken)
                            .addHeader("Accept", "application/json")
                            .build();
                    Response entityResponse = HTTP_CLIENT.newCall(entityRequest).execute();
                    try {
                        assertEquals(HttpStatus.SC_OK, entityResponse.code(),
                                "The EnergyReport entity should be accessible with a valid token.");
                    } finally {
                        entityResponse.body().close();
                    }
                });
    }

    // --- LOCAL.MD: Unauthenticated Access Rejection Step ---

    /**
     * Verifies that an unauthenticated GET request to the provider data service is rejected with HTTP 401.
     */
    @Then("An unauthenticated request to the provider data service returns 401.")
    public void unauthenticatedRequestReturns401() throws Exception {
        Request unauthenticatedRequest = new Request.Builder()
                .get()
                .url(MPOperationsEnvironment.PROVIDER_API_ADDRESS + "/ngsi-ld/v1/entities/" + ENERGY_REPORT_ENTITY_ID)
                .addHeader("Accept", "application/json")
                .build();
        Response response = HTTP_CLIENT.newCall(unauthenticatedRequest).execute();
        try {
            assertEquals(HttpStatus.SC_UNAUTHORIZED, response.code(),
                    "An unauthenticated request should be rejected with 401.");
        } finally {
            response.body().close();
        }
    }

    /**
     * Verifies that the public portal workload is healthy through its TLS ingress.
     */
    @Then("The Energy Insights Portal health endpoint is ready.")
    public void energyInsightsPortalHealthIsReady() {
        Awaitility.await().atMost(Duration.ofSeconds(60)).untilAsserted(() -> {
            Request healthRequest = new Request.Builder()
                    .get()
                    .url(ENERGY_PORTAL_ADDRESS + "/health")
                    .build();
            try (Response healthResponse = HTTP_CLIENT.newCall(healthRequest).execute()) {
                assertEquals(HttpStatus.SC_OK, healthResponse.code(),
                        "The Energy Insights Portal health endpoint should be ready.");
            }
        });
    }

    /**
     * Verifies that the public portal landing page can be opened before Wallet authentication.
     */
    @Then("The Energy Insights Portal landing page is reachable.")
    public void energyInsightsPortalLandingPageIsReachable() {
        Awaitility.await().atMost(Duration.ofSeconds(60)).untilAsserted(() -> {
            Request landingPageRequest = new Request.Builder()
                    .get()
                    .url(ENERGY_PORTAL_ADDRESS + "/")
                    .build();
            try (Response landingPageResponse = HTTP_CLIENT.newCall(landingPageRequest).execute()) {
                assertEquals(HttpStatus.SC_OK, landingPageResponse.code(),
                        "The Energy Insights Portal landing page should be returned.");
                assertNotNull(landingPageResponse.body(), "The portal landing page should have a response body.");
                assertTrue(landingPageResponse.body().string().contains("Energy Insights"),
                        "The landing page should identify the Energy Insights Portal.");
            }
        });
    }

    // --- LOCAL.MD: Marketplace and Service Buying Flow Steps ---

    /**
     * Creates the "M&P K8S Small" product specification at the provider's TMForum API.
     * Includes both credentialsConfig (OperatorCredential with OPERATOR role) and
     * policyConfig (ODRL policy restricting numNodes to 3) characteristics as documented in LOCAL.MD.
     */
    @When("The provider creates a K8S Small product specification with credentials and policy config.")
    public void createSmallProductSpec() throws Exception {
        productSpecSmallId = createProductSpecWithPolicy(
                "M&P K8S Small",
                "Managed cluster provisioning restricted to three nodes.",
                MPOperationsEnvironment.PROVIDER_API_ADDRESS + "/ngsi-ld/v1/entities",
                "OperatorCredential",
                "OPERATOR",
                buildClusterPolicy(SMALL_POLICY_ID, buildSmallPolicyRefinements()));
    }

    /**
     * Creates the "M&P K8S" (full) product specification at the provider's TMForum API.
     * Includes both credentialsConfig (OperatorCredential with OPERATOR role) and
     * policyConfig (ODRL policy allowing unrestricted K8SCluster creation) characteristics.
     */
    @When("The provider creates a K8S Full product specification with credentials and policy config.")
    public void createFullProductSpec() throws Exception {
        productSpecFullId = createProductSpecWithPolicy(
                "M&P K8S",
                "Managed cluster provisioning without the three-node plan restriction.",
                MPOperationsEnvironment.PROVIDER_API_ADDRESS + "/ngsi-ld/v1/entities",
                "OperatorCredential",
                "OPERATOR",
                buildClusterPolicy(FULL_POLICY_ID, buildFullPolicyRefinements()));
    }

    /**
     * Creates the "M&P K8S Cluster API" service specification, carrying the policy that restricts
     * cluster creation. The policy lives on the service rather than on the product: an access policy
     * protects an API, and in TMForum an API is a ServiceSpecification.
     * <p>
     * Note the container names of the characteristic plane differ from the product specification -
     * specCharacteristic instead of productSpecCharacteristic, and characteristicValueSpecification
     * instead of productSpecCharacteristicValue.
     */
    @When("The provider creates a K8S Small service specification with the cluster policy.")
    public void createSmallServiceSpec() throws Exception {
        Map<String, Object> policy = buildClusterPolicy(SMALL_POLICY_ID, buildSmallPolicyRefinements());
        Map<String, Object> serviceSpec = Map.of(
                "name", "M&P K8S Cluster API",
                "version", "1.0.0",
                "lifecycleStatus", "ACTIVE",
                "specCharacteristic", List.of(Map.of(
                        "id", "policyConfig",
                        "name", "Policy for creation of K8S clusters.",
                        "valueType", AUTHORIZATION_POLICY_VALUE_TYPE,
                        "characteristicValueSpecification", List.of(Map.of(
                                "isDefault", true,
                                "value", policy)))));

        RequestBody body = RequestBody.create(OBJECT_MAPPER.writeValueAsString(serviceSpec),
                okhttp3.MediaType.parse(MediaType.APPLICATION_JSON));
        Request request = new Request.Builder()
                .post(body)
                .url(MPOperationsEnvironment.TMF_DIRECT_ADDRESS
                        + "/tmf-api/serviceCatalogManagement/v4/serviceSpecification")
                .build();
        Response response = HTTP_CLIENT.newCall(request).execute();
        try {
            assertEquals(HttpStatus.SC_CREATED, response.code(),
                    "The service specification should have been created.");
            serviceSpecId = OBJECT_MAPPER.readValue(response.body().string(), Map.class).get("id").toString();
        } finally {
            response.body().close();
        }
    }

    /**
     * Creates a product specification that carries only the credential configuration and delegates
     * its policy to the referenced service specification.
     */
    @When("The provider creates a product specification composed of the service specification.")
    public void createComposedProductSpec() throws Exception {
        assertNotNull(serviceSpecId, "The service specification must be created first.");

        Map<String, Object> credentialsValue = Map.of(
                "credentialsType", "OperatorCredential",
                "claims", List.of(
                        Map.of("name", "roles",
                                "path", "$.roles[?(@.target==\"" + MPOperationsEnvironment.PROVIDER_DID + "\")].names[*]",
                                "allowedValues", List.of("OPERATOR"))));

        Map<String, Object> productSpec = Map.of(
                "brand", "M&P Operations",
                "version", "1.0.0",
                "lifecycleStatus", "ACTIVE",
                "name", "M&P K8S Composed",
                "serviceSpecification", List.of(Map.of("id", serviceSpecId)),
                "productSpecCharacteristic", List.of(Map.of(
                        "id", "credentialsConfig",
                        "name", "Credentials Config",
                        "valueType", "credentialsConfiguration",
                        "productSpecCharacteristicValue", List.of(Map.of(
                                "isDefault", true,
                                "value", credentialsValue)))));

        RequestBody body = RequestBody.create(OBJECT_MAPPER.writeValueAsString(productSpec),
                okhttp3.MediaType.parse(MediaType.APPLICATION_JSON));
        Request request = new Request.Builder()
                .post(body)
                .url(MPOperationsEnvironment.TMF_DIRECT_ADDRESS
                        + "/tmf-api/productCatalogManagement/v4/productSpecification")
                .build();
        Response response = HTTP_CLIENT.newCall(request).execute();
        try {
            assertEquals(HttpStatus.SC_CREATED, response.code(),
                    "The composed product specification should have been created.");
            composedProductSpecId = OBJECT_MAPPER.readValue(response.body().string(), Map.class)
                    .get("id").toString();
        } finally {
            response.body().close();
        }
    }

    /**
     * Creates a product offering for the composed product specification.
     */
    @When("The provider creates a product offering for the composed specification.")
    public void createComposedProductOffering() throws Exception {
        assertNotNull(composedProductSpecId, "The composed product spec must be created first.");
        createProductOffering("M&P K8S Offering Composed", composedProductSpecId);
    }

    /**
     * Creates the Energy Insights Portal product specification from its standalone JSON policy.
     * Contract Management uses its credential and policy characteristics to authorize a consumer
     * LegalPersonCredential carrying the READER role after the order is completed.
     */
    @When("The provider creates an Energy Insights Portal product specification with credentials and policy config.")
    public void createEnergyPortalProductSpec() throws Exception {
        String policyResource = "/policies/energy-insights-portal.json";
        try (InputStream policyStream = getClass().getResourceAsStream(policyResource)) {
            if (policyStream == null) {
                throw new IOException("Missing Energy Insights policy resource: " + policyResource);
            }
            Map<String, Object> policy = OBJECT_MAPPER.readValue(policyStream, new TypeReference<>() {});
            productSpecEnergyPortalId = createProductSpecWithPolicy(
                    ENERGY_PORTAL_PRODUCT_SPEC_NAME,
                    "Open the Wallet-gated portal to view the provider's protected daily energy report.",
                    ENERGY_PORTAL_ADDRESS + "/",
                    "LegalPersonCredential",
                    "READER",
                    policy);
        }
    }

    /**
     * Creates a Small product offering referencing the Small product specification.
     */
    @When("The provider creates a Small product offering referencing the Small specification.")
    public void createSmallProductOffering() throws Exception {
        assertNotNull(productSpecSmallId, "The Small product spec must be created first.");
        createProductOffering("M&P K8S Offering Small", productSpecSmallId);
    }

    /**
     * Creates a Full product offering referencing the Full product specification.
     */
    @When("The provider creates a Full product offering referencing the Full specification.")
    public void createFullProductOffering() throws Exception {
        assertNotNull(productSpecFullId, "The Full product spec must be created first.");
        createProductOffering("M&P K8S Offering", productSpecFullId);
    }

    /**
     * Creates the launched storefront offering for the Energy Insights Portal.
     */
    @When("The provider creates an Energy Insights Portal offering referencing the Portal specification.")
    public void createEnergyPortalProductOffering() throws Exception {
        assertNotNull(productSpecEnergyPortalId, "The Energy Portal product spec must be created first.");
        createProductOffering(ENERGY_PORTAL_OFFERING_NAME, productSpecEnergyPortalId);
    }

    /**
     * Verifies that exactly three launched product offerings are available at the provider's TMForum API.
     * The Marketplace storefront applies this same lifecycle filter.
     */
    @Then("The three demo product offerings are available at the provider TMForum API.")
    public void demoOfferingsAvailable() throws Exception {
        Request offerRequest = new Request.Builder()
                .get()
                .url(MPOperationsEnvironment.TMF_DIRECT_ADDRESS
                        + "/tmf-api/productCatalogManagement/v4/productOffering?lifecycleStatus=Launched")
                .build();
        Response offerResponse = HTTP_CLIENT.newCall(offerRequest).execute();
        try {
            assertEquals(HttpStatus.SC_OK, offerResponse.code(), "The offerings should be returned.");
            String offeringResponseBody = offerResponse.body().string();
            List<ProductOfferingVO> offers = OBJECT_MAPPER.readValue(
                    offeringResponseBody, new TypeReference<List<ProductOfferingVO>>() {
                    });
            assertEquals(3, offers.size(), "There should be exactly three demo product offerings.");
            Set<String> offeringNames = new HashSet<>();
            offers.forEach(offering -> offeringNames.add(offering.getName()));
            assertEquals(Set.of("M&P K8S Offering Small", "M&P K8S Offering", ENERGY_PORTAL_OFFERING_NAME),
                    offeringNames, "The expected K8S and Energy Portal offerings should be launched.");
            ProductOfferingVO portalOffering = offers.stream()
                    .filter(offering -> ENERGY_PORTAL_OFFERING_NAME.equals(offering.getName()))
                    .findFirst()
                    .orElseThrow(() -> new AssertionFailedError("The Energy Portal offering should be available."));
            assertEquals("Launched", portalOffering.getLifecycleStatus());
            assertEquals(Boolean.TRUE, portalOffering.getIsSellable());
            assertEquals(Boolean.FALSE, portalOffering.getIsBundle());
            assertNotNull(portalOffering.getProductSpecification(),
                    "The Energy Portal offering should reference its specification.");
            assertEquals(productSpecEnergyPortalId, portalOffering.getProductSpecification().getId());

            JsonNode offeringDocuments = OBJECT_MAPPER.readTree(offeringResponseBody);
            assertTrue(offeringDocuments.isArray(), "The offering collection should be a JSON array.");
            offeringDocuments.forEach(offeringDocument -> {
                String offeringName = offeringDocument.path("name").asText("unnamed offering");
                // TMForum API 2.x does not store empty lists, so a free offering has no price field.
                JsonNode offeringPrice = offeringDocument.path("productOfferingPrice");
                assertTrue(offeringPrice.isMissingNode() || offeringPrice.isArray(),
                        "productOfferingPrice must be absent or an array: " + offeringName);
                assertEquals(0, offeringPrice.size(),
                        "The demo offering should be free, i.e. have no price: " + offeringName);
            });
        } finally {
            offerResponse.body().close();
        }
    }

    /**
     * Verifies the exact storefront endpoint, credential, and ODRL policy characteristics of the
     * Energy Insights Portal product specification.
     */
    @Then("The Energy Insights Portal product specification exposes the expected access characteristics.")
    public void energyPortalSpecificationHasExpectedCharacteristics() throws Exception {
        assertNotNull(productSpecEnergyPortalId, "The Energy Portal product spec must be created first.");
        Request specificationRequest = new Request.Builder()
                .get()
                .url(MPOperationsEnvironment.TMF_DIRECT_ADDRESS
                        + "/tmf-api/productCatalogManagement/v4/productSpecification/"
                        + productSpecEnergyPortalId)
                .build();
        try (Response specificationResponse = HTTP_CLIENT.newCall(specificationRequest).execute()) {
            assertEquals(HttpStatus.SC_OK, specificationResponse.code(),
                    "The Energy Portal product specification should be returned.");
            ProductSpecificationVO specification = OBJECT_MAPPER.readValue(
                    specificationResponse.body().string(), ProductSpecificationVO.class);

            assertEquals(ENERGY_PORTAL_PRODUCT_SPEC_NAME, specification.getName());
            assertEquals("Launched", specification.getLifecycleStatus());
            assertNotNull(specification.getRelatedParty(),
                    "The portal specification should identify its Marketplace seller.");
            List<RelatedPartyVO> sellers = specification.getRelatedParty().stream()
                    .filter(relatedParty -> MARKETPLACE_SELLER_ROLE.equals(relatedParty.getRole()))
                    .toList();
            assertEquals(1, sellers.size(),
                    "The portal specification should expose exactly one Marketplace seller.");
            assertEquals(providerMarketplaceOrganizationId, sellers.get(0).getId());
            assertEquals(URI.create(providerMarketplaceOrganizationId), sellers.get(0).getHref());
            Request marketplaceConfigRequest = new Request.Builder()
                    .get()
                    .url(MARKETPLACE_ADDRESS + "/config")
                    .build();
            try (Response marketplaceConfigResponse = HTTP_CLIENT.newCall(marketplaceConfigRequest).execute()) {
                assertEquals(HttpStatus.SC_OK, marketplaceConfigResponse.code(),
                        "The Marketplace runtime configuration should be available.");
                JsonNode marketplaceConfig = OBJECT_MAPPER.readTree(marketplaceConfigResponse.body().string());
                assertEquals(marketplaceConfig.path("roles").path("seller").asText(), sellers.get(0).getRole(),
                        "The product seller role must match the Marketplace runtime value exactly, including case.");
            }
            assertEquals(Set.of("endpointUrl", "endpointDescription", "credentialsConfig", "policyConfig"),
                    specification.getProductSpecCharacteristic().stream()
                            .map(ProductSpecificationCharacteristicVO::getId)
                            .collect(java.util.stream.Collectors.toSet()),
                    "The portal specification should expose exactly the four demo characteristics.");
            assertEquals(ENERGY_PORTAL_ADDRESS + "/", characteristicValue(specification, "endpointUrl"));

            JsonNode credentials = OBJECT_MAPPER.valueToTree(characteristicValue(specification, "credentialsConfig"));
            assertEquals("LegalPersonCredential", credentials.path("credentialsType").asText());
            JsonNode roleClaim = singletonObjectOrArrayElement(
                    credentials.path("claims"), "The credential claims configuration");
            assertEquals("roles", roleClaim.path("name").asText());
            assertEquals("$.roles[?(@.target==\"" + MPOperationsEnvironment.PROVIDER_DID + "\")].names[*]",
                    roleClaim.path("path").asText());
            assertEquals(List.of("READER"), scalarOrArrayTextValues(
                    roleClaim.path("allowedValues"), "The credential claim allowed values"));

            JsonNode policy = OBJECT_MAPPER.valueToTree(characteristicValue(specification, "policyConfig"));
            assertEquals(ENERGY_PORTAL_POLICY_ID, policy.path("@id").asText());
            assertEquals(ENERGY_PORTAL_POLICY_ID, policy.path("odrl:uid").asText());
            assertEquals("odrl:read", policy.path("odrl:permission").path("odrl:action").asText());
            JsonNode targetConstraint = singletonObjectOrArrayElement(
                    policy.path("odrl:permission").path("odrl:target").path("odrl:refinement"),
                    "The EnergyReport target refinement");
            assertEquals("ngsi-ld:entityType", targetConstraint.path("odrl:leftOperand").asText());
            assertEquals("odrl:eq", targetConstraint.path("odrl:operator").asText());
            assertEquals("EnergyReport", targetConstraint.path("odrl:rightOperand").asText());
            JsonNode assigneeConstraints = policy.path("odrl:permission").path("odrl:assignee")
                    .path("odrl:refinement").path("odrl:and");
            assertTrue(assigneeConstraints.isArray(), "The assignee constraints should be an array.");
            assertEquals(2, assigneeConstraints.size(), "The assignee should constrain both role and credential type.");
            assertEquals("READER", assigneeConstraints.get(0).path("odrl:rightOperand").path("@value").asText());
            assertEquals("LegalPersonCredential",
                    assigneeConstraints.get(1).path("odrl:rightOperand").path("@value").asText());
        }
    }

    /**
     * Registers Fancy Marketplace as an organization at M&P Operations using the representative's
     * user credential via the OID4VP-authenticated TMForum API endpoint.
     */
    @When("Fancy Marketplace representative registers at M&P Operations.")
    public void representativeRegistersAtMP() throws Exception {
        String accessToken = getAccessTokenForFancyMarketplace(USER_CREDENTIAL, DEFAULT_SCOPE,
                MPOperationsEnvironment.PROVIDER_API_ADDRESS);

        CharacteristicVO didCharacteristic = new CharacteristicVO()
                .name("did")
                .value(FancyMarketplaceEnvironment.CONSUMER_DID);

        OrganizationCreateVO organizationCreateVO = new OrganizationCreateVO()
                .organizationType("Consumer")
                .name("Fancy Marketplace Inc.")
                .tradingName(FancyMarketplaceEnvironment.CONSUMER_DID)
                .externalReference(List.of(new ExternalReferenceVO()
                        .externalReferenceType("idm_id")
                        .name(FancyMarketplaceEnvironment.CONSUMER_DID)))
                .partyCharacteristic(List.of(didCharacteristic));

        RequestBody organizationCreateBody = RequestBody.create(
                OBJECT_MAPPER.writeValueAsString(organizationCreateVO),
                okhttp3.MediaType.parse(MediaType.APPLICATION_JSON));
        Request organizationCreateRequest = new Request.Builder()
                .post(organizationCreateBody)
                .url(MPOperationsEnvironment.TM_FORUM_API_ADDRESS + "/tmf-api/party/v4/organization")
                .addHeader("Authorization", "Bearer " + accessToken)
                .build();
        Response organizationCreateResponse = HTTP_CLIENT.newCall(organizationCreateRequest).execute();
        try {
            assertEquals(HttpStatus.SC_CREATED, organizationCreateResponse.code(),
                    "The organization should have been created.");
            fancyMarketplaceRegistration = OBJECT_MAPPER.readValue(
                    organizationCreateResponse.body().string(), OrganizationVO.class);
        } finally {
            organizationCreateResponse.body().close();
        }
    }

    /**
     * Verifies that Fancy Marketplace is registered as an organization at M&P Operations.
     */
    @Then("Fancy Marketplace is registered as an organization at M&P Operations.")
    public void fmIsRegisteredOrganization() {
        assertNotNull(fancyMarketplaceRegistration, "The Fancy Marketplace registration should exist.");
        assertNotNull(fancyMarketplaceRegistration.getId(),
                "The registration should have an ID.");
    }

    /**
     * Buys the first available product offering at M&P Operations on behalf of the
     * Fancy Marketplace representative: lists offerings, creates and completes a product order.
     */
    @When("Fancy Marketplace representative buys the first available offering.")
    public void representativeBuysFirstOffering() throws Exception {
        representativeBuysOffering(null);
    }

    /**
     * Buys the named Energy Portal product so this scenario cannot accidentally depend on storefront
     * ordering if another offering survives an incomplete cleanup.
     */
    @When("Fancy Marketplace representative buys the Energy Insights Portal offering.")
    public void representativeBuysEnergyPortalOffering() throws Exception {
        representativeBuysOffering(ENERGY_PORTAL_OFFERING_NAME);
    }

    private void representativeBuysOffering(String offeringName) throws Exception {
        assertNotNull(fancyMarketplaceRegistration,
                "Fancy Marketplace must be registered before buying.");

        String accessToken = getAccessTokenForFancyMarketplace(USER_CREDENTIAL, DEFAULT_SCOPE,
                MPOperationsEnvironment.PROVIDER_API_ADDRESS);

        // List offerings
        Request offerRequest = new Request.Builder()
                .get()
                .url(MPOperationsEnvironment.TM_FORUM_API_ADDRESS
                        + "/tmf-api/productCatalogManagement/v4/productOffering")
                .addHeader("Authorization", "Bearer " + accessToken)
                .build();
        Response offerResponse = HTTP_CLIENT.newCall(offerRequest).execute();
        assertEquals(HttpStatus.SC_OK, offerResponse.code(), "The offerings should be returned.");
        List<ProductOfferingVO> offers = OBJECT_MAPPER.readValue(
                offerResponse.body().string(), new TypeReference<List<ProductOfferingVO>>() {
                });
        offerResponse.body().close();
        assertFalse(offers.isEmpty(), "At least one offering should be available.");

        ProductOfferingVO selectedOffering = offeringName == null
                ? offers.get(0)
                : offers.stream()
                        .filter(offering -> offeringName.equals(offering.getName()))
                        .findFirst()
                        .orElseThrow(() -> new AssertionFailedError(
                                "The expected offering is not available: " + offeringName));
        String offerId = selectedOffering.getId();

        // The portal regression deliberately uses the Marketplace endpoint used by the browser.
        // The older K8S scenarios retain their direct TMForum order fixture for compatibility.
        ProductOrderVO productOrderVO;
        if (ENERGY_PORTAL_OFFERING_NAME.equals(offeringName)) {
            productOrderVO = createProductOrderThroughMarketplace(offerId, accessToken);
        } else {
            // Create product order
            ProductOfferingRefVO productOfferingRefVO = new ProductOfferingRefVO().id(offerId);
            ProductOrderItemVO pod = new ProductOrderItemVO()
                    .id("marketplace-order-item")
                    .action(OrderItemActionTypeVO.ADD)
                    .productOffering(productOfferingRefVO);
            RelatedPartyVO relatedPartyVO = new RelatedPartyVO()
                    .id(fancyMarketplaceRegistration.getId());
            ProductOrderCreateVO poc = new ProductOrderCreateVO()
                    .productOrderItem(List.of(pod))
                    .relatedParty(List.of(relatedPartyVO));
            RequestBody pocBody = RequestBody.create(
                    OBJECT_MAPPER.writeValueAsString(poc),
                    okhttp3.MediaType.parse(MediaType.APPLICATION_JSON));
            Request pocRequest = new Request.Builder()
                    .post(pocBody)
                    .url(MPOperationsEnvironment.TM_FORUM_API_ADDRESS
                            + "/tmf-api/productOrderingManagement/v4/productOrder")
                    .addHeader("Authorization", "Bearer " + accessToken)
                    .build();
            Response pocResponse = HTTP_CLIENT.newCall(pocRequest).execute();
            assertEquals(HttpStatus.SC_CREATED, pocResponse.code(),
                    "The product order should have been created.");
            productOrderVO = OBJECT_MAPPER.readValue(
                    pocResponse.body().string(), ProductOrderVO.class);
            pocResponse.body().close();
        }

        // Complete the order
        ProductOrderUpdateVO productOrderUpdateVO = new ProductOrderUpdateVO()
                .state(ProductOrderStateTypeVO.COMPLETED);
        RequestBody updateBody = RequestBody.create(
                OBJECT_MAPPER.writeValueAsString(productOrderUpdateVO),
                okhttp3.MediaType.parse(MediaType.APPLICATION_JSON));
        Request updateRequest = new Request.Builder()
                .patch(updateBody)
                .url(MPOperationsEnvironment.TM_FORUM_API_ADDRESS
                        + "/tmf-api/productOrderingManagement/v4/productOrder/"
                        + productOrderVO.getId())
                .addHeader("Authorization", "Bearer " + accessToken)
                .build();
        Response updateResponse = HTTP_CLIENT.newCall(updateRequest).execute();
        updateResponse.body().close();
        assertEquals(HttpStatus.SC_OK, updateResponse.code(),
                "The product order should have been completed.");
    }

    /**
     * Creates the Energy Portal order through the same Logic Proxy routes and free-price shape used
     * by the browser checkout. This catches offerings that TMForum accepts but Charging cannot
     * process, such as a free one that TMForum returns without {@code productOfferingPrice}.
     */
    private ProductOrderVO createProductOrderThroughMarketplace(
            String offerId, String marketplaceAccessToken) throws Exception {
        Map<String, Object> postalAddress = Map.of(
                "contactType", "PostalAddress",
                "city", "Vienna",
                "country", "AT",
                "postCode", "1234",
                "stateOrProvince", "Vienna",
                "street1", "Demo Street 1");
        Map<String, Object> billingAccount = new LinkedHashMap<>();
        billingAccount.put("name", "Energy Insights integration test");
        billingAccount.put("contact", List.of(Map.of("contactMedium", List.of(
                Map.of("mediumType", "Email", "preferred", true,
                        "characteristic", Map.of(
                                "contactType", "Email",
                                "emailAddress", "employee@consumer.org")),
                Map.of("mediumType", "PostalAddress", "preferred", true,
                        "characteristic", postalAddress)))));
        billingAccount.put("relatedParty", List.of(Map.of(
                "id", fancyMarketplaceRegistration.getId(),
                "name", FancyMarketplaceEnvironment.CONSUMER_DID,
                "href", fancyMarketplaceRegistration.getId(),
                "role", MARKETPLACE_SELLER_ROLE)));
        billingAccount.put("state", "Defined");

        RequestBody billingBody = RequestBody.create(
                OBJECT_MAPPER.writeValueAsString(billingAccount),
                okhttp3.MediaType.parse(MediaType.APPLICATION_JSON));
        Request billingRequest = new Request.Builder()
                .post(billingBody)
                .url(MARKETPLACE_ADDRESS + "/account/billingAccount/")
                .addHeader("Authorization", "Bearer " + marketplaceAccessToken)
                .addHeader("X-Organization", FancyMarketplaceEnvironment.CONSUMER_DID)
                .build();

        String billingAccountId;
        try (Response billingResponse = HTTP_CLIENT.newCall(billingRequest).execute()) {
            String responseBody = billingResponse.body().string();
            assertEquals(HttpStatus.SC_CREATED, billingResponse.code(),
                    "The Marketplace checkout billing account should be created. Response: " + responseBody);
            billingAccountId = OBJECT_MAPPER.readTree(responseBody).path("id").asText();
            assertFalse(billingAccountId.isBlank(), "The Marketplace billing account should have an ID.");
        }

        ObjectNode orderItem = OBJECT_MAPPER.createObjectNode();
        orderItem.put("id", offerId);
        orderItem.put("action", "add");
        orderItem.set("productOffering", OBJECT_MAPPER.valueToTree(Map.of(
                "id", offerId,
                "href", offerId)));
        orderItem.set("itemTotalPrice", OBJECT_MAPPER.createArrayNode());
        ObjectNode product = OBJECT_MAPPER.createObjectNode();
        product.set("productCharacteristic", OBJECT_MAPPER.createArrayNode());
        orderItem.set("product", product);

        ObjectNode order = OBJECT_MAPPER.createObjectNode();
        order.set("productOrderItem", OBJECT_MAPPER.createArrayNode().add(orderItem));
        order.set("relatedParty", OBJECT_MAPPER.valueToTree(List.of(Map.of(
                "id", fancyMarketplaceRegistration.getId(),
                "href", fancyMarketplaceRegistration.getId(),
                "role", "customer"))));
        order.put("priority", "4");
        order.set("billingAccount", OBJECT_MAPPER.valueToTree(Map.of(
                "id", billingAccountId,
                "href", billingAccountId)));
        order.put("notificationContact", "employee@consumer.org");

        RequestBody orderBody = RequestBody.create(
                OBJECT_MAPPER.writeValueAsString(order),
                okhttp3.MediaType.parse(MediaType.APPLICATION_JSON));
        Request orderRequest = new Request.Builder()
                .post(orderBody)
                .url(MARKETPLACE_ADDRESS + "/ordering/productOrder")
                .addHeader("Authorization", "Bearer " + marketplaceAccessToken)
                .addHeader("X-Organization", FancyMarketplaceEnvironment.CONSUMER_DID)
                .build();
        try (Response orderResponse = HTTP_CLIENT.newCall(orderRequest).execute()) {
            String responseBody = orderResponse.body().string();
            assertEquals(HttpStatus.SC_CREATED, orderResponse.code(),
                    "The Marketplace Logic Proxy should accept the free portal checkout. Response: " + responseBody);
            return OBJECT_MAPPER.readValue(responseBody, ProductOrderVO.class);
        }
    }

    /**
     * Proves that Wallet authentication succeeds before checkout while authorization still denies
     * access to the protected EnergyReport resource.
     */
    @Then("Fancy Marketplace employee has no Energy Insights Portal access before purchase.")
    public void employeeCannotReadEnergyReportBeforePortalPurchase() throws Exception {
        String legalPersonToken = getAccessTokenForFancyMarketplace(
                LEGAL_PERSON_CREDENTIAL, LEGAL_SCOPE, MPOperationsEnvironment.PROVIDER_API_ADDRESS);
        Request entityRequest = createEnergyReportReadRequest(legalPersonToken);
        try (Response entityResponse = HTTP_CLIENT.newCall(entityRequest).execute()) {
            assertEquals(HttpStatus.SC_FORBIDDEN, entityResponse.code(),
                    "An authenticated LegalPersonCredential without the purchased portal policy should receive 403.");
        }
    }

    /**
     * Waits for Contract Management to install the exact policy carried by the purchased portal
     * specification. Keeping this separate from the data-access assertion makes policy propagation
     * failures explicit in the Marketplace scenario.
     */
    @Then("The Energy Insights Portal purchase policy is installed at the provider PAP.")
    public void energyPortalPurchasePolicyIsInstalled() {
        Awaitility.await().atMost(Duration.ofSeconds(ORDER_PROPAGATION_TIMEOUT_SECONDS)).untilAsserted(() -> {
            Request policiesRequest = new Request.Builder()
                    .url(PROVIDER_PAP_ADDRESS + "/policy")
                    .get()
                    .build();
            try (Response policiesResponse = HTTP_CLIENT.newCall(policiesRequest).execute()) {
                assertEquals(HttpStatus.SC_OK, policiesResponse.code(),
                        "The provider PAP should return its active policies.");
                assertNotNull(policiesResponse.body(), "The PAP response should contain a policy list.");
                assertTrue(policiesResponse.body().string().contains(ENERGY_PORTAL_POLICY_ID),
                        "The completed portal order should install the exact Energy Insights policy.");
            }
        });
    }

    /**
     * Waits for order fulfilment to update the provider PAP, then reads and validates the purchased
     * EnergyReport using the same automated LegalPersonCredential fixture used before purchase.
     */
    @Then("Fancy Marketplace employee can read the Energy Insights Portal report after purchase.")
    public void employeeCanReadPurchasedEnergyPortalReport() {
        Awaitility.await().atMost(Duration.ofSeconds(ORDER_PROPAGATION_TIMEOUT_SECONDS)).untilAsserted(() -> {
            try {
                String accessToken = getAccessTokenForFancyMarketplace(
                        LEGAL_PERSON_CREDENTIAL, LEGAL_SCOPE, MPOperationsEnvironment.PROVIDER_API_ADDRESS);
                try (Response entityResponse = HTTP_CLIENT.newCall(createEnergyReportReadRequest(accessToken)).execute()) {
                    assertEquals(HttpStatus.SC_OK, entityResponse.code(),
                            "The purchased Energy Portal report should be returned.");
                    Map<String, Object> report = OBJECT_MAPPER.readValue(
                            entityResponse.body().string(), new TypeReference<Map<String, Object>>() {
                            });
                    assertEquals(ENERGY_REPORT_ENTITY_ID, report.get("id"));
                    assertEquals("EnergyReport", report.get("type"));
                    assertEquals("94", ((Map<?, ?>) report.get("consumption")).get("value"));
                    assertEquals("kWh", ((Map<?, ?>) report.get("unit")).get("value"));
                    assertEquals("2026-07-15", ((Map<?, ?>) report.get("period")).get("value"));
                    assertEquals("62", ((Map<?, ?>) report.get("renewableShare")).get("value"));
                }
            } catch (Throwable t) {
                throw new AssertionFailedError("Energy Portal access has not propagated yet: " + t.getMessage());
            }
        });
    }

    /**
     * Verifies that the Fancy Marketplace operator can create a K8S cluster with the specified
     * number of nodes. Waits for contract management propagation to complete.
     *
     * @see #createK8SClusterWithNodes(String, String, int)
     */
    @Then("Fancy Marketplace operator can create a K8S cluster with {int} nodes.")
    public void operatorCanCreateClusterWithNodes(int numNodes) throws Exception {
        String entityId = numNodes <= 3 ? K8S_CLUSTER_ENTITY_ID : K8S_CLUSTER_BIG_ENTITY_ID;
        Awaitility.await().atMost(Duration.ofSeconds(ORDER_PROPAGATION_TIMEOUT_SECONDS)).untilAsserted(() -> {
            try {
                String accessToken = getAccessTokenForFancyMarketplace(
                        OPERATOR_CREDENTIAL, OPERATOR_SCOPE, MPOperationsEnvironment.PROVIDER_API_ADDRESS);
                Response creationResponse = createK8SClusterWithNodes(accessToken, entityId, numNodes);
                try {
                    assertEquals(HttpStatus.SC_CREATED, creationResponse.code(),
                            String.format("The cluster with %d and id %s nodes should have been created.", numNodes, entityId));
                } finally {
                    creationResponse.body().close();
                }
            } catch (Throwable t) {
                throw new AssertionFailedError(String.format(
                        "Cluster creation with %d nodes failed: %s", numNodes, t.getMessage()));
            }
        });
        createdEntities.add(entityId);
    }

    /**
     * Verifies that the Fancy Marketplace operator cannot create a K8S cluster with the specified
     * number of nodes (e.g., when restricted by the small offering policy).
     */
    @Then("Fancy Marketplace operator cannot create a K8S cluster with {int} nodes.")
    public void operatorCannotCreateClusterWithNodes(int numNodes) throws Exception {
        String entityId = numNodes <= 3 ? K8S_CLUSTER_ENTITY_ID : K8S_CLUSTER_BIG_ENTITY_ID;
        // Allow a brief pause for policy propagation, then verify rejection
        Awaitility.await().atMost(Duration.ofSeconds(ORDER_PROPAGATION_TIMEOUT_SECONDS)).untilAsserted(() -> {
            try {
                String accessToken = getAccessTokenForFancyMarketplace(
                        OPERATOR_CREDENTIAL, OPERATOR_SCOPE, MPOperationsEnvironment.PROVIDER_API_ADDRESS);
                Response creationResponse = createK8SClusterWithNodes(accessToken, entityId, numNodes);
                try {
                    assertTrue(creationResponse.code() == HttpStatus.SC_FORBIDDEN
                                    || creationResponse.code() == HttpStatus.SC_UNAUTHORIZED,
                            String.format("Cluster creation with %d nodes should be forbidden, got %d.",
                                    numNodes, creationResponse.code()));
                } finally {
                    creationResponse.body().close();
                }
            } catch (Throwable t) {
                throw new AssertionFailedError(String.format(
                        "Unexpected error checking cluster restriction with %d nodes for entity %s: %s",
                        numNodes, entityId, t.getMessage()));
            }
        });
    }

    // --- Helper methods for marketplace flow ---

    /**
     * Finds or creates the provider organization record used by BAE's Wallet profile and cart UI.
     * The ID is generated by the TMForum API, so it must be discovered rather than hard-coded.
     */
    private String ensureProviderMarketplaceOrganization() throws Exception {
        if (providerMarketplaceOrganizationId != null) {
            return providerMarketplaceOrganizationId;
        }

        String organizationsUrl = MPOperationsEnvironment.TMF_DIRECT_ADDRESS + "/tmf-api/party/v4/organization";
        Request listRequest = new Request.Builder()
                .get()
                .url(organizationsUrl + "?limit=999")
                .build();
        try (Response listResponse = HTTP_CLIENT.newCall(listRequest).execute()) {
            assertEquals(HttpStatus.SC_OK, listResponse.code(),
                    "The provider organizations should be available before seeding Marketplace products.");
            List<OrganizationVO> organizations = OBJECT_MAPPER.readValue(
                    listResponse.body().string(), new TypeReference<List<OrganizationVO>>() {
                    });
            Optional<OrganizationVO> existingOrganization = organizations.stream()
                    .filter(organization -> MPOperationsEnvironment.PROVIDER_DID.equals(
                            organization.getTradingName()))
                    .findFirst();
            if (existingOrganization.isPresent()) {
                providerMarketplaceOrganizationId = existingOrganization.get().getId();
                return providerMarketplaceOrganizationId;
            }
        }

        OrganizationCreateVO providerOrganization = new OrganizationCreateVO()
                .tradingName(MPOperationsEnvironment.PROVIDER_DID)
                .externalReference(List.of(new ExternalReferenceVO()
                        .externalReferenceType("idm_id")
                        .name(MPOperationsEnvironment.PROVIDER_DID)));
        RequestBody organizationBody = RequestBody.create(
                OBJECT_MAPPER.writeValueAsString(providerOrganization),
                okhttp3.MediaType.parse(MediaType.APPLICATION_JSON));
        Request createRequest = new Request.Builder()
                .post(organizationBody)
                .url(organizationsUrl)
                .build();
        try (Response createResponse = HTTP_CLIENT.newCall(createRequest).execute()) {
            assertEquals(HttpStatus.SC_CREATED, createResponse.code(),
                    "The provider Marketplace seller organization should be created.");
            OrganizationVO createdOrganization = OBJECT_MAPPER.readValue(
                    createResponse.body().string(), OrganizationVO.class);
            providerMarketplaceOrganizationId = createdOrganization.getId();
            assertNotNull(providerMarketplaceOrganizationId,
                    "The provider Marketplace seller organization should have an ID.");
            return providerMarketplaceOrganizationId;
        }
    }

    /**
     * Publishes a product specification using the supplied ODRL policy unchanged, whether loaded
     * from a JSON resource or built by the K8S fixtures.
     */
    private String createProductSpecWithPolicy(String specName, String description, String endpointUrl,
                                               String credentialType, String requiredRole,
                                               Map<String, Object> odrlPolicy) throws Exception {
        String sellerOrganizationId = ensureProviderMarketplaceOrganization();
        Map<String, Object> credentialsValue = Map.of(
                "credentialsType", credentialType,
                "claims", List.of(
                        Map.of("name", "roles",
                                "path", "$.roles[?(@.target==\"" + MPOperationsEnvironment.PROVIDER_DID + "\")].names[*]",
                                "allowedValues", List.of(requiredRole))));

        ProductSpecificationCreateVO pscVo = new ProductSpecificationCreateVO()
                .brand("M&P Operations")
                .version("1.0.0")
                .lifecycleStatus("Launched")
                .description(description)
                .name(specName)
                .relatedParty(List.of(OBJECT_MAPPER.convertValue(Map.of(
                        "id", sellerOrganizationId,
                        "href", sellerOrganizationId,
                        "role", MARKETPLACE_SELLER_ROLE), RelatedPartyVO.class)))
                .productSpecCharacteristic(List.of(
                        new ProductSpecificationCharacteristicVO()
                                .id("endpointUrl")
                                .name("Protected API endpoint")
                                .valueType("endpointUrl")
                                .productSpecCharacteristicValue(List.of(
                                        new CharacteristicValueSpecificationVO()
                                                .isDefault(true)
                                                .value(endpointUrl))),
                        new ProductSpecificationCharacteristicVO()
                                .id("endpointDescription")
                                .name("Protected API endpoint description")
                                .valueType("endpointDescription")
                                .productSpecCharacteristicValue(List.of(
                                        new CharacteristicValueSpecificationVO()
                                                .isDefault(true)
                                                .value(description))),
                        new ProductSpecificationCharacteristicVO()
                                .id("credentialsConfig")
                                .name("Credentials Config")
                                .atSchemaLocation(URI.create(CREDENTIALS_CONFIG_SCHEMA))
                                .valueType("credentialsConfiguration")
                                .productSpecCharacteristicValue(List.of(
                                        new CharacteristicValueSpecificationVO()
                                                .isDefault(true)
                                                .value(credentialsValue))),
                        new ProductSpecificationCharacteristicVO()
                                .id("policyConfig")
                                .name("Authorization policy for " + specName)
                                .atSchemaLocation(URI.create(POLICY_CONFIG_SCHEMA))
                                .valueType("authorizationPolicy")
                                .productSpecCharacteristicValue(List.of(
                                        new CharacteristicValueSpecificationVO()
                                                .isDefault(true)
                                                .value(odrlPolicy)))));

        RequestBody specBody = RequestBody.create(
                OBJECT_MAPPER.writeValueAsString(pscVo),
                okhttp3.MediaType.parse(MediaType.APPLICATION_JSON));
        Request specRequest = new Request.Builder()
                .post(specBody)
                .url(MPOperationsEnvironment.TMF_DIRECT_ADDRESS
                        + "/tmf-api/productCatalogManagement/v4/productSpecification")
                .build();
        Response specResponse = HTTP_CLIENT.newCall(specRequest).execute();
        try {
            assertEquals(HttpStatus.SC_CREATED, specResponse.code(),
                    "The product specification should have been created.");
            ProductSpecificationVO createdSpec = OBJECT_MAPPER.readValue(
                    specResponse.body().string(), ProductSpecificationVO.class);
            return createdSpec.getId();
        } finally {
            specResponse.body().close();
        }
    }

    private Object characteristicValue(ProductSpecificationVO specification, String characteristicId) {
        ProductSpecificationCharacteristicVO characteristic = specification.getProductSpecCharacteristic().stream()
                .filter(candidate -> characteristicId.equals(candidate.getId()))
                .findFirst()
                .orElseThrow(() -> new AssertionFailedError(
                        "The expected product characteristic is missing: " + characteristicId));
        assertEquals(1, characteristic.getProductSpecCharacteristicValue().size(),
                "The product characteristic should expose one default value: " + characteristicId);
        CharacteristicValueSpecificationVO characteristicValue =
                characteristic.getProductSpecCharacteristicValue().get(0);
        assertEquals(Boolean.TRUE, characteristicValue.getIsDefault(),
                "The product characteristic value should be the default: " + characteristicId);
        return characteristicValue.getValue();
    }

    /**
     * The TMForum API uses NGSI-LD's compact JSON representation, which unwraps singleton arrays
     * when a product characteristic is read back. Accept both the submitted array and the compacted
     * object while still requiring exactly one configured value.
     */
    private JsonNode singletonObjectOrArrayElement(JsonNode value, String description) {
        if (value.isArray()) {
            assertEquals(1, value.size(), description + " should contain exactly one value.");
            return value.get(0);
        }
        assertTrue(value.isObject(), description + " should be an object or a singleton array.");
        return value;
    }

    /**
     * Applies the same singleton compaction rule to string values such as credential allowedValues.
     */
    private List<String> scalarOrArrayTextValues(JsonNode value, String description) {
        if (value.isArray()) {
            List<String> values = new ArrayList<>();
            value.forEach(element -> {
                assertTrue(element.isTextual(), description + " should contain only strings.");
                values.add(element.asText());
            });
            return values;
        }
        assertTrue(value.isTextual(), description + " should be a string or an array of strings.");
        return List.of(value.asText());
    }

    /**
     * Builds the ODRL target refinement list for the "small" K8S policy,
     * which restricts entity type to K8SCluster and numNodes to 3.
     */
    private List<Map<String, Object>> buildSmallPolicyRefinements() {
        return List.of(
                Map.of("@type", "odrl:Constraint",
                        "odrl:leftOperand", "ngsi-ld:entityType",
                        "odrl:operator", "odrl:eq",
                        "odrl:rightOperand", "K8SCluster"),
                Map.of("@type", "odrl:Constraint",
                        "http:bodyValue", "$.numNodes.value",
                        "odrl:operator", "odrl:eq",
                        "odrl:rightOperand", "3"));
    }

    /**
     * Builds the ODRL target refinement list for the "full" K8S policy,
     * which only restricts entity type to K8SCluster (no numNodes restriction).
     */
    private List<Map<String, Object>> buildFullPolicyRefinements() {
        return List.of(
                Map.of("@type", "odrl:Constraint",
                        "odrl:leftOperand", "ngsi-ld:entityType",
                        "odrl:operator", "odrl:eq",
                        "odrl:rightOperand", "K8SCluster"));
    }

    private Request createEnergyReportReadRequest(String accessToken) {
        return new Request.Builder()
                .get()
                .url(MPOperationsEnvironment.PROVIDER_API_ADDRESS
                        + "/ngsi-ld/v1/entities/" + ENERGY_REPORT_ENTITY_ID)
                .addHeader("Authorization", "Bearer " + accessToken)
                .addHeader("Accept", "application/json")
                .build();
    }

    /**
     * Builds the ODRL policy that allows an OperatorCredential holder to act on K8S clusters,
     * refined by the given target constraints.
     *
     * @param policyId          the {@code odrl:uid} of the policy - unique per policy, since the
     *                          ODRL-PAP keys an installed policy by it plus the order id
     * @param targetRefinements the constraints restricting what may be created
     * @return the policy, ready to be put into a characteristic value
     */
    private Map<String, Object> buildClusterPolicy(String policyId, List<Map<String, Object>> targetRefinements) {
        Map<String, Object> odrlPolicy = new LinkedHashMap<>();
        odrlPolicy.put("@context", Map.of("odrl", "http://www.w3.org/ns/odrl/2/"));
        odrlPolicy.put("@id", policyId);
        odrlPolicy.put("odrl:uid", policyId);
        odrlPolicy.put("@type", "odrl:Policy");

        Map<String, Object> permission = new LinkedHashMap<>();
        permission.put("odrl:assigner", "https://www.mp-operation.org/");
        permission.put("odrl:target", Map.of(
                "@type", "odrl:AssetCollection",
                "odrl:source", "urn:asset",
                "odrl:refinement", targetRefinements));
        permission.put("odrl:assignee", Map.of(
                "@type", "odrl:PartyCollection",
                "odrl:source", "urn:user",
                "odrl:refinement", Map.of(
                        "@type", "odrl:LogicalConstraint",
                        "odrl:and", List.of(
                                Map.of("@type", "odrl:Constraint",
                                        "odrl:leftOperand", "vc:role",
                                        "odrl:operator", "odrl:hasPart",
                                        "odrl:rightOperand", Map.of("@value", "OPERATOR", "@type", "xsd:string")),
                                Map.of("@type", "odrl:Constraint",
                                        "odrl:leftOperand", "vc:type",
                                        "odrl:operator", "odrl:hasPart",
                                        "odrl:rightOperand", Map.of("@value", "OperatorCredential", "@type", "xsd:string"))))));
        permission.put("odrl:action", "odrl:use");
        odrlPolicy.put("odrl:permission", permission);
        return odrlPolicy;
    }

    /**
     * Creates a product offering at the provider's TMForum API referencing the given specification.
     *
     * @param offeringName the name of the product offering
     * @param specId       the product specification ID to reference
     */
    private void createProductOffering(String offeringName, String specId) throws Exception {
        ProductOfferingCreateVO productOfferingCreate = new ProductOfferingCreateVO()
                .lifecycleStatus("Launched")
                .name(offeringName)
                .description("Purchase credential-based access to " + offeringName + ".")
                .isBundle(false)
                .isSellable(true)
                .version("1.0.0")
                .productOfferingPrice(List.of())
                .productSpecification(new ProductSpecificationRefVO().id(specId));

        // The shared test mapper omits empty collections. Send the empty price list explicitly anyway:
        // TMForum API 1.x stores it, and Charging Backend before 11.10.0 needs it at checkout.
        ObjectNode offeringPayload = OBJECT_MAPPER.valueToTree(productOfferingCreate);
        offeringPayload.set("productOfferingPrice", OBJECT_MAPPER.createArrayNode());
        offeringPayload.set("productOfferingTerm", OBJECT_MAPPER.valueToTree(List.of(
                Map.of("name", "procurement", "description", "manual"))));
        RequestBody offeringBody = RequestBody.create(
                OBJECT_MAPPER.writeValueAsString(offeringPayload),
                okhttp3.MediaType.parse(MediaType.APPLICATION_JSON));
        Request offeringRequest = new Request.Builder()
                .post(offeringBody)
                .url(MPOperationsEnvironment.TMF_DIRECT_ADDRESS
                        + "/tmf-api/productCatalogManagement/v4/productOffering")
                .build();
        Response offeringResponse = HTTP_CLIENT.newCall(offeringRequest).execute();
        offeringResponse.body().close();
        assertEquals(HttpStatus.SC_CREATED, offeringResponse.code(),
                "The product offering should have been created.");
    }

    /**
     * Creates a K8S cluster entity with the specified number of nodes.
     *
     * @param accessToken the bearer token for authentication
     * @param entityId    the NGSI-LD entity ID
     * @param numNodes    the number of cluster nodes
     * @return the HTTP response from the creation request
     */
    private Response createK8SClusterWithNodes(String accessToken, String entityId,
                                               int numNodes) throws Exception {
        Map<String, Object> clusterEntity = Map.of(
                "type", "K8SCluster",
                "id", entityId,
                "name", Map.of("type", "Property", "value", "Fancy Marketplace Cluster"),
                "numNodes", Map.of("type", "Property", "value", String.valueOf(numNodes)),
                "k8sVersion", Map.of("type", "Property", "value", "1.26.0"));
        RequestBody clusterBody = RequestBody.create(
                OBJECT_MAPPER.writeValueAsString(clusterEntity),
                okhttp3.MediaType.parse(MediaType.APPLICATION_JSON));
        Request creationRequest = new Request.Builder()
                .post(clusterBody)
                .url(MPOperationsEnvironment.PROVIDER_API_ADDRESS + "/ngsi-ld/v1/entities")
                .addHeader("Authorization", "Bearer " + accessToken)
                .addHeader("Accept", "application/json")
                .build();
        return HTTP_CLIENT.newCall(creationRequest).execute();
    }

}
