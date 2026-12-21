package org.fiware.dataspace.it.components;

/**
 * Where the local deployment is reached. On a laptop that is {@code 127.0.0.1.nip.io}; the demo can
 * also publish the hosts a browser opens under a domain of its own (demo/VM.md), and then exports
 * that domain and the password of its accounts to the tests, see demo/demo-settings.sh.
 */
public final class DemoSettings {

	/** The domain of every host of the local deployment, unless the demo sets another one. */
	public static final String LAPTOP_DOMAIN = "127.0.0.1.nip.io";

	private static final String BASE_DOMAIN_VARIABLE = "DSC_DEMO_BASE_DOMAIN";
	private static final String USER_PASSWORD_VARIABLE = "DSC_DEMO_USER_PASSWORD";
	private static final String LAPTOP_USER_PASSWORD = "test";

	private DemoSettings() {
	}

	/** The address of one of the hosts that move with the demo's domain, e.g. {@code marketplace}. */
	public static String publicAddress(String name) {
		return "https://" + name + "." + setting(BASE_DOMAIN_VARIABLE, LAPTOP_DOMAIN);
	}

	/** The password of the users the realms of the local deployment are created with. */
	public static String userPassword() {
		return setting(USER_PASSWORD_VARIABLE, LAPTOP_USER_PASSWORD);
	}

	private static String setting(String variable, String laptopValue) {
		String value = System.getenv(variable);
		return value == null || value.isBlank() ? laptopValue : value;
	}
}
